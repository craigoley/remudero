import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { createEscalationTriageHistoryReader, ESCALATION_TRIAGE_EVIDENCE_SLICE } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const slice = ESCALATION_TRIAGE_EVIDENCE_SLICE;
const row = (id: string) => ({ step: "fix.dispatch", task_id: id, head_sha: "head", mode: "ci-log" });
const snapshotPath = (dir: string) => join(dir, "cache", "rotation-slices", `${encodeURIComponent(slice.holder).replaceAll(".", "%2E")}.json`);
const archivePath = (dir: string, day: number) => join(dir, `ledger.2026-10-0${day}T00-00-00-000Z.ndjson.gz`);
const addArchive = (dir: string, day: number, id: string) => writeFileSync(archivePath(dir, day), gzipSync(`${JSON.stringify(row(id))}\n`));

function history(t: TestContext) {
  const data = writeLedger([row("live")], { rotations: [1, 2, 3].map((day) => ({ at: `2026-10-0${day}T00:00:00.000Z`, gz: true, rows: [row(`day-${day}`)] })) });
  t.after(() => rmSync(data.dir, { recursive: true, force: true }));
  return data;
}

/** Runs `work` and reports how many rotations were turned into JSON in each turn of the event loop. */
async function rotationsPerTurn(work: () => Promise<unknown>): Promise<number[]> {
  const turns = new Map<number, number>();
  const stringify = JSON.stringify;
  let turn = 0;
  let ticking = true;
  const tick = (): void => { turn++; if (ticking) setImmediate(tick); };
  setImmediate(tick);
  JSON.stringify = ((value: { rotations?: unknown[]; name?: string; read?: unknown } | undefined, ...rest: []) => {
    const rotations = Array.isArray(value?.rotations) ? value.rotations.length : value?.name?.endsWith(".ndjson.gz") && value.read ? 1 : 0;
    if (rotations > 0) turns.set(turn, (turns.get(turn) ?? 0) + rotations);
    return stringify(value, ...rest);
  }) as typeof stringify;
  try { await work(); }
  finally { JSON.stringify = stringify; ticking = false; }
  return [...turns.values()];
}

test("a shared slice snapshot is not written again while its rotations stay the same", async (t) => {
  const data = history(t);
  const path = snapshotPath(data.dir);
  const daemon = createEscalationTriageHistoryReader({ slice });
  await daemon(data.dir);
  const first = statSync(path).ino;
  data.append([row("tail")]);
  assert.equal((await daemon(data.dir)).rows.at(-1)?.task_id, "tail", "the live file's new row is still read");
  assert.equal(statSync(path).ino, first, "the same reader leaves its own snapshot in place");
  await createEscalationTriageHistoryReader({ slice })(data.dir);
  assert.equal(statSync(path).ino, first, "a reader that answered from the snapshot leaves it in place");

  addArchive(data.dir, 4, "day-4");
  await daemon(data.dir);
  assert.notEqual(statSync(path).ino, first, "a new rotation is published");
  const fresh = createEscalationTriageHistoryReader({ slice });
  assert.deepEqual(fresh.current(data.dir).rows.map((entry) => entry.task_id), ["day-1", "day-2", "day-3", "day-4", "live", "tail"]);
  assert.equal(fresh.lastLoad().snapshotHit, true);
  assert.equal(fresh.lastLoad().rotationsRead, 0);
});

test("a shared slice snapshot is written one rotation per turn of the event loop", async (t) => {
  const data = history(t);
  const daemon = createEscalationTriageHistoryReader({ slice });
  assert.deepEqual(await rotationsPerTurn(() => daemon(data.dir)), [1, 1, 1]);
  const snapshot = JSON.parse(readFileSync(snapshotPath(data.dir), "utf8"));
  assert.deepEqual([snapshot.schema, snapshot.holder, typeof snapshot.reducerVersion], [1, slice.holder, "string"]);
  assert.deepEqual(snapshot.rotations.map((entry: { name: string; read: { rows: unknown[] } }) => [join(data.dir, entry.name), entry.read.rows]),
    [1, 2, 3].map((day) => [archivePath(data.dir, day), [row(`day-${day}`)]]));
});

test("a rotation that changes while the snapshot is written leaves the old snapshot in place", async (t) => {
  const data = history(t);
  const path = snapshotPath(data.dir);
  const daemon = createEscalationTriageHistoryReader({ slice });
  await daemon(data.dir);
  const before = readFileSync(path, "utf8");
  addArchive(data.dir, 4, "day-4");
  const stringify = JSON.stringify;
  JSON.stringify = ((value: { name?: string; read?: unknown } | undefined, ...rest: []) => {
    if (value?.name?.includes("2026-10-02") && value.read) addArchive(data.dir, 3, "changed-with-more-bytes");
    return stringify(value, ...rest);
  }) as typeof stringify;
  try { await daemon(data.dir); }
  finally { JSON.stringify = stringify; }
  assert.equal(readFileSync(path, "utf8"), before);
  assert.deepEqual(readdirSync(dirname(path)).filter((name) => name.endsWith(".tmp")), []);
  assert.deepEqual((await daemon(data.dir)).rows.map((entry) => entry.task_id), ["day-1", "day-2", "changed-with-more-bytes", "day-4", "live"]);
  assert.notEqual(readFileSync(path, "utf8"), before, "the next read publishes the changed history");
});
