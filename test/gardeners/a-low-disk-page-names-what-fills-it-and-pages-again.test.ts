import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import * as gardener from "#src/lib/host-resource-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = Date.parse("2026-12-15T18:00:00Z");
const GIB = 1024 ** 2;

/** A gardener whose passes read one beat each, five minutes apart, on a data disk with a 20 GiB reserve. */
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}low-disk-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pages: Escalation[] = [];
  let beats = 0;
  const pass = async (freeGib: number, extra: Record<string, string> = {}): Promise<void> => {
    const fields = {
      beat_ts: new Date(NOW + beats++ * 300_000).toISOString(),
      root_fs_device: "/dev/root", root_fs_free_kb: String(40 * GIB), root_fs_reserve_kb: String(10 * GIB),
      state_fs_device: "/dev/data", state_fs_free_kb: String(freeGib * GIB), state_fs_reserve_kb: String(20 * GIB),
      ...extra,
    };
    await gardener.runHostResourcePassAsync({
      stateDir: dir,
      clock: fixedClock(NOW),
      readHeartbeats: async () => [{ host: "azure", payload: Object.entries(fields).map(([k, v]) => `${k}=${v}`).join("\n") }],
      planOrigins: () => [],
      // The falling trend escalates on its own; only the reserve's pages are under test.
      escalate: (e) => { if (e.taskId.startsWith("host-reserve-")) pages.push(e); return `https://example.test/issues/${pages.length}`; },
      log: () => {},
    });
  };
  return { pages, pass };
}

const measured = (sizes: Record<string, number>, device = "/dev/data"): Record<string, string> => Object.fromEntries(
  Object.entries(sizes).flatMap(([name, gib]) => [[`consumer_${name}_kb`, String(gib * GIB)], [`consumer_${name}_device`, device]]));

test("W1-T17933: a low-disk page names the consumers of the last beat that measured them", async (t) => {
  const f = fixture(t);
  await f.pass(40, measured({ compiled_builds: 18, codex_home: 21 }));
  await f.pass(38, measured({ compiled_builds: 20, codex_home: 21, rmd: 100 }));
  await f.pass(25);
  assert.equal(f.pages.length, 1);
  assert.deepEqual(f.pages[0]!.detail.split("\n").filter((line) => line.startsWith("- ")),
    ["- codex_home: 21.0 GiB", "- compiled_builds: 20.0 GiB"], "the whole volume's own size names nothing on it");
  assert.match(f.pages[0]!.detail, /Largest measured consumers at 2026-12-15T18:05:00\.000Z:/);
  assert.doesNotMatch(f.pages[0]!.detail, /No measured consumers/);
});

test("W1-T17933: sizes measured on another device or never measured stay unnamed", async (t) => {
  const f = fixture(t);
  await f.pass(40, measured({ elsewhere: 30 }, "/dev/scratch"));
  await f.pass(38, measured({ rmd: 100 }));
  await f.pass(25);
  assert.match(f.pages[0]!.detail, /No measured consumers on state/);
  assert.doesNotMatch(f.pages[0]!.detail, /elsewhere|Largest/);
});

test("W1-T17933: a disk that keeps filling pages again at the reserve, at half and at a quarter of it", async (t) => {
  const f = fixture(t);
  for (const free of [25, 24, 20, 19, 12, 10, 9, 14, 9, 5, 4, 1]) await f.pass(free);
  assert.deepEqual(f.pages.map((p) => p.summary.match(/is ([\d.]+) GiB/)![1]), ["25.0", "20.0", "10.0", "5.0"]);
  assert.equal(new Set(f.pages.map((p) => p.taskId)).size, 1);
  assert.equal(new Set(f.pages.map((p) => p.summary)).size, 4, "a repeat summary would be dropped as a duplicate");
});

test("W1-T17933: a fall past several steps pages once, and a recovery starts over", async (t) => {
  const f = fixture(t);
  await f.pass(3);
  await f.pass(2);
  assert.equal(f.pages.length, 1);
  await f.pass(31);
  await f.pass(26);
  await f.pass(9);
  assert.equal(f.pages.length, 3);
});

test("a low-disk page names repeated sizes with the time they were measured", async (t) => {
  const f = fixture(t);
  await f.pass(25, { ...measured({ state_backups: 23 }), consumer_measured_ts: "2026-12-15T16:30:00Z" });
  assert.match(f.pages[0]!.detail, /Largest measured consumers at 2026-12-15T16:30:00\.000Z:\n- state_backups: 23\.0 GiB/);
});

test("sizes that several beats repeat count once, at the time they were measured", (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}low-disk-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = (minutes: number): string => fixedClock(NOW + minutes * 60_000).iso();
  // A walk each six hours finds 6 GiB more; the beats between two walks repeat its sizes.
  for (let hour = 0; hour <= 24; hour++) {
    const walk = Math.floor(hour / 6);
    const payload = { beat_ts: at(hour * 60 + 5), root_fs_device: "/dev/root", state_fs_device: "/dev/data",
      state_fs_free_kb: String((100 - hour) * GIB), ...measured({ state_backups: 10 + 6 * walk }), consumer_measured_ts: at(walk * 360) };
    gardener.appendNewSamples(dir, [gardener.sampleFromPayload("azure", payload)!], NOW + hour * 3_600_000);
  }
  const samples = gardener.readSamples(dir);
  assert.equal(samples.length, 25, "every beat keeps its free space");
  assert.deepEqual(samples.filter((s) => "state_backups" in s.consumers).map((s) => s.consumersTs), [0, 360, 720, 1080, 1440].map(at));
  const projection = gardener.projectSeries(samples.map((s) => ({ x: s.tsMs, y: gardener.freeOf(s, "state")! })))!;
  const grower = gardener.attributeGrowth(samples, projection, "state")!;
  assert.deepEqual([grower.consumer, grower.points, Math.round(grower.growthKbPerHour)], ["state_backups", 5, GIB], "1 GiB an hour, as it grew");
});
