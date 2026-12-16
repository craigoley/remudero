// The SRE lane's flow history is read by askers that look back at most 12 days, but it held every rotation.
// OBSERVED 2026-12-16 on the Azure host: 263,508 rows (99 MB), and 187,349 of its 200,822 cli.invoked rows were over
// 7 days old. It now reads and holds only the rotations its widest asker's window opens.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { createIncrementalLedgerUnion } from "#src/lib/ledger-union.js";
import { SRE_LANE_DETECTORS, SRE_LANE_FLOW_SLICE, sliceFlowRows } from "#src/lib/sre-lane.js";
import { createEscalationTriageHistoryReader } from "#src/lib/sweep.js";

const DAY_MS = 24 * 60 * 60_000;
const row = (ts: string, id: string) => JSON.stringify({ ts, step: "cli.invoked", run_id: id, task_id: "CLI" }) + "\n";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-sre-flow-window-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Stamped 44 days before the newest rotation, and not gzip: a read of it would fail the strict union.
  writeFileSync(join(root, "ledger.2026-11-01T00-00-00-000Z.ndjson.gz"), "not gzip, and outside every asker's window");
  writeFileSync(join(root, "ledger.2026-12-10T00-00-00-000Z.ndjson.gz"), gzipSync(row("2026-12-09T23:00:00.000Z", "recent")));
  writeFileSync(join(root, "ledger.2026-12-15T00-00-00-000Z.ndjson"), row("2026-12-14T23:00:00.000Z", "newest"));
  writeFileSync(join(root, "ledger.ndjson"), row("2026-12-15T01:00:00.000Z", "live"));
  return root;
}

test("the SRE lane's flow history reads and holds only the rotations its askers' window opens", async t => {
  const root = fixture(t);
  assert.equal(SRE_LANE_FLOW_SLICE.rotationWindowMs, 12 * DAY_MS, "control: the widest asker, Idle-capacity, looks back 12 days");
  const history = createEscalationTriageHistoryReader({ slice: SRE_LANE_FLOW_SLICE });
  const read = await history(root);
  assert.equal(read.ok, true, `the rotation before the window was opened: ${read.unread.join(", ")}`);
  assert.deepEqual(read.rows.map(r => r.run_id), ["recent", "newest", "live"]);
  assert.equal(history.lastLoad().rotations, 2, "only the two rotations inside the window are loaded");
});

test("a windowed incremental union read over unchanged rotations reads them no second time", t => {
  const root = fixture(t);
  const union = createIncrementalLedgerUnion({ holder: "test.windowed-union", reducerVersion: "1" });
  const first = union(root, { step: "cli.invoked", refuseIncomplete: true, rotationWindowMs: 7 * DAY_MS });
  assert.equal(first.ok, true);
  assert.deepEqual(first.rows.map(r => r.run_id), ["recent", "newest", "live"]);
  const second = union(root, { step: "cli.invoked", refuseIncomplete: true, rotationWindowMs: 7 * DAY_MS });
  assert.deepEqual(second.rows, first.rows);
  assert.ok(union.lastPass().readBytes < 64, `the second read re-read ${union.lastPass().readBytes} bytes`);
});

test("a detector that looks back further than the flow history window keeps its own reader", async () => {
  const history = async () => ({ stateDir: "", archiveFiles: [], archiveCount: 0, liveFileRead: false, unread: [], unclassified: [],
    ok: true, rows: [], torn: 0, filesRead: 0 });
  assert.notEqual(sliceFlowRows({ flowHistory: history, stateDir: "/state" }, SRE_LANE_DETECTORS), undefined,
    "control: the registered detectors read the slice");
  const wide = { ...SRE_LANE_DETECTORS[1]!, policy: { ...SRE_LANE_DETECTORS[1]!.policy, longMs: 13 * DAY_MS } };
  assert.equal(sliceFlowRows({ flowHistory: history, stateDir: "/state" }, [wide]), undefined);
  const readRows = sliceFlowRows({ flowHistory: history, stateDir: "/state" }, SRE_LANE_DETECTORS)!;
  const now = Date.parse("2026-12-15T00:00:00.000Z");
  await assert.rejects(async () => readRows(now - 13 * DAY_MS, now, { reader: "Wider", inputs: ["cli.invoked"] }), /Wider asks further back/);
  assert.deepEqual(await readRows(now - 12 * DAY_MS, now, { reader: "Idle-capacity", inputs: ["cli.invoked"] }), []);
});
