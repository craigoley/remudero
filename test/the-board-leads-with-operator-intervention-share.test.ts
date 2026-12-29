import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { interventionLedgerFields, interventionShareLine, measureInterventionShare, publishInterventionShare, readInterventionShareRows } from "#src/lib/operator-interventions.js";
import { runSreLanePass } from "#src/lib/sre-lane.js";
import { buildStatusBoard, renderStatusBoardText, type StatusBoardDeps } from "#src/lib/status-board.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const start = Date.parse("2026-12-28T00:00:00Z");
const end = start + 86_400_000;
const at = new Date(start + 3_600_000).toISOString();
const action = (target: string, surface: "pr" | "control" = "pr", when = at) => ({
  ts: when, step: "operator.intervention", ...interventionLedgerFields({ at: when, surface, action: "push", target,
    actor: "operator", cause_class: "own-red", source: "github" }),
});
const merged = (pr: number) => ({ ts: new Date(end + 1).toISOString(), merged_at: at, step: "pr.terminal", state: "merged", pr_number: pr });
const rows = [merged(1), merged(1), merged(2), action("pr#1@abc"), action("pr#1@def"), action("pr#3"), action("fleet", "control")];
const deps: StatusBoardDeps = {
  queryService: () => ({ running: false, pid: null }), repoDir: "/nonexistent/intervention-share-repo",
  now: () => end, resolveOriginMainSha: () => undefined, isPidAlive: () => false,
  github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined,
    prBody: () => undefined, readFailed: () => false }, readPushedRunBranches: () => "",
};

describe("test/the-board-leads-with-operator-intervention-share.test.ts", () => {
  test("W1-T8266: the hand-touched share is computed over merged fleet PRs", () => {
    const measure = measureInterventionShare(rows, start, end);
    assert.equal(measure.merged, 2);
    assert.equal(measure.touched, 1);
    assert.equal(measure.share, 0.5);
    assert.deepEqual(measure.surfaces, { pr: 3, control: 1 });
    assert.equal(measure.classes["own-red"], 4);
    assert.equal(measureInterventionShare([], start, end).share, null);
    assert.equal(measureInterventionShare([merged(1), action("pr#1", "pr", new Date(start - 1).toISOString())], start, end).touched, 1);
  });

  test("W1-T8266: one intervention.share row per UTC day", async (t) => {
    const ledger = writeLedger(rows, { scope: t });
    const pass = () => runSreLanePass({ stateDir: ledger.dir, root: ledger.dir, clock: fixedClock(end),
      mergedLastDay: () => 0, readEvents: () => [], hasOpenTask: () => false, framesFor: () => [],
      mergedPrsSince: () => [], log: () => {}, detectors: [], readFlowRows: async () => [] });
    await pass();
    await pass();
    const daily = () => readFileSync(ledger.path, "utf8").trim().split("\n").map(line => JSON.parse(line))
      .filter(row => row.step === "intervention.share");
    assert.equal(daily().length, 1);
    assert.equal(daily()[0].day, "2026-12-28");
    assert.equal(daily()[0].share, 0.5);
    assert.deepEqual(daily()[0].median7d, { count: 0, control: 0, share: null });
    assert.equal(buildStatusBoard(ledger.dir, ledger.path, deps).interventionShareDaily?.day, "2026-12-28");
    await publishInterventionShare(ledger.dir, end + 86_400_000);
    assert.equal(daily().length, 2);
  });

  test("W1-T8266: the board line names count, share and leading class", (t) => {
    const ledger = writeLedger(rows, { scope: t });
    const model = buildStatusBoard(ledger.dir, ledger.path, deps);
    const text = renderStatusBoardText(model, { colourEnabled: false });
    assert.match(text.split("\n")[2]!, /interventions : 4 last 24 h; hand-touched 1\/2 \(50.0%\); leading own-red 4/);
    assert.match(text, /7-day median 0 actions, 50.0%/);
  });

  test("W1-T8266: an unreadable ledger reads unknown", async (t) => {
    const ledger = writeLedger([], { scope: t });
    writeFileSync(ledger.path, "{broken\n");
    assert.equal(readInterventionShareRows(ledger.dir), undefined);
    const model = buildStatusBoard(ledger.dir, ledger.path, deps);
    assert.match(renderStatusBoardText(model, { colourEnabled: false }), /^interventions : unknown \(ledger unreadable\)/m);
    await publishInterventionShare(ledger.dir, end);
    assert.equal(readFileSync(ledger.path, "utf8"), "{broken\n");
    assert.match(interventionShareLine(readInterventionShareRows(join(ledger.dir, "missing")), end), /unknown/);
    for (const damaged of ['{"step":"worker.tool_lineage",', '{"step":"operator.intervention","at":}']) {
      writeFileSync(ledger.path, damaged + "\n");
      assert.equal(readInterventionShareRows(ledger.dir), undefined, "damaged rows remain visible to the strict reader");
    }
  });

  test("intervention share reads rotated actions and merge facts", async (t) => {
    const ledger = writeLedger([], { scope: t, rotations: [{ at: new Date(end).toISOString(), rows, gz: true }] });
    assert.match(interventionShareLine(readInterventionShareRows(ledger.dir), end), /hand-touched 1\/2 \(50.0%\)/);
    await publishInterventionShare(ledger.dir, end);
    const published = readInterventionShareRows(ledger.dir)!.filter(row => row.step === "intervention.share");
    assert.equal(published.length, 1);
    const restarted = writeLedger([], { scope: t, rotations: [{ at: new Date(end).toISOString(), rows: published, gz: true }] });
    await publishInterventionShare(restarted.dir, end);
    assert.equal(readFileSync(restarted.path, "utf8"), "", "an archived publication suppresses a repeat after restart");
  });

  test("intervention share publishes nothing from a ledger with no action, merge or earlier share", async (t) => {
    const ledger = writeLedger([{ ts: at, step: "daemon.pause" }], { scope: t });
    const before = readFileSync(ledger.path, "utf8");
    await publishInterventionShare(ledger.dir, end);
    assert.equal(readFileSync(ledger.path, "utf8"), before);
  });

  test("intervention share withholds publication when cold archives are excluded", async (t) => {
    const ledger = writeLedger(rows, { scope: t });
    mkdirSync(join(ledger.dir, "ledger-cold"));
    writeFileSync(join(ledger.dir, "ledger-cold", "index.ndjson"), JSON.stringify({
      archive: "ledger.2026-12-28T00-00-00-000Z.ndjson.gz", last_ts: at,
    }) + "\n");
    const before = readFileSync(ledger.path, "utf8");
    assert.equal(readInterventionShareRows(ledger.dir), undefined);
    assert.match(interventionShareLine(readInterventionShareRows(ledger.dir), end), /unknown/);
    await publishInterventionShare(ledger.dir, end);
    assert.equal(readFileSync(ledger.path, "utf8"), before);
  });

  test("intervention share withholds publication for a torn rotated ledger", async (t) => {
    const ledger = writeLedger(rows, { scope: t, rotations: [{ at: new Date(end).toISOString(), rows: [] }] });
    writeFileSync(join(ledger.dir, "ledger.2026-12-29T00-00-00-000Z.ndjson"), "{broken\n");
    const before = readFileSync(ledger.path, "utf8");
    assert.equal(readInterventionShareRows(ledger.dir), undefined);
    await publishInterventionShare(ledger.dir, end);
    assert.equal(readFileSync(ledger.path, "utf8"), before);
  });


  test("intervention share refuses an unreadable archive and excludes future actions", async (t) => {
    const ledger = writeLedger([], { scope: t, rotations: [{ at: "2026-12-29T00:00:00.000Z", rows, gz: true }] });
    writeFileSync(join(ledger.dir, "ledger.2026-12-29T00-00-00-000Z.ndjson.gz"), "not gzip");
    assert.equal(readInterventionShareRows(ledger.dir), undefined);
    await publishInterventionShare(ledger.dir, end);
    assert.equal(readFileSync(ledger.path, "utf8"), "");
    assert.equal(measureInterventionShare([merged(1), action("pr#1", "pr", new Date(end).toISOString())], start, end).touched, 0);
    assert.equal(measureInterventionShare([action("fleet", "control"), action("fleet", "control")], start, end).count, 1);
  });
});
