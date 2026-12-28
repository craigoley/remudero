import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { boardObservationPath, createBoardSnapshotCache } from "#src/lib/board-snapshot-cache.js";
import { clockFromMillisFn, fixedClock } from "#src/lib/clock.js";
import type { BoardPrRest } from "#src/lib/open-prs-rest.js";

const start = Date.parse("2026-12-28T00:00:00.000Z");
const rows: BoardPrRest[] = [{ number: 1, url: "https://github.com/o/r/pull/1", state: "MERGED",
  headRefName: "topic", headRefOid: "abc", body: "", title: "merged", autoMergeRequest: null,
  updatedAt: "2026-12-27T00:00:00Z" }];

test("W1-T19514: board_snapshot.observation_refused no longer recurs", (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), "rmd-observation-generation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = start;
  const seeded = createBoardSnapshotCache(root, "o", "r", { clock: clockFromMillisFn(() => now) });
  assert.equal(seeded.commitClosed(rows), true);
  const oldCaches = [seeded, ...[2, 3].map((pass) => createBoardSnapshotCache(root, "o", "r", {
    clock: fixedClock(start + (pass + 3) * 60_000),
  }))];
  now = start + 240_000;
  // Serve and tick-read each keep a writable cache of this same repository. A changed issue collection replaces
  // the shared file even though its closed rows stay the same.
  const other = createBoardSnapshotCache(root, "o", "r", { clock: fixedClock(start + 120_000) });
  assert.equal(other.commitIssues([]), true);
  assert.equal(other.commitClosed(rows), true);
  const sidecar = boardObservationPath(root, "o", "r");
  const valid = fs.readFileSync(sidecar, "utf8");
  const events: string[] = [];
  for (let pass = 1; pass <= 3; pass++) {
    // A later successful unchanged read in the old cache must not overwrite the new generation's certificate.
    const old = oldCaches[pass - 1]!;
    assert.equal(old.commitClosed(rows), true);
    assert.equal(old.rows!().closedObservedAt, new Date(start + (pass + 3) * 60_000).toISOString(),
      "the successful source read still advances this cache’s in-memory observation");
    assert.equal(fs.readFileSync(sidecar, "utf8"), valid);
    const reader = createBoardSnapshotCache(root, "o", "r", {
      clock: fixedClock(start + 600_000), log: (event) => events.push(event),
    });
    assert.equal(reader.rows!().closedObservedAt, new Date(start + 120_000).toISOString());
  }
  assert.ok(events.includes("board_snapshot.loaded"), "positive control: readers loaded the saved corpus");
  assert.equal(events.includes("board_snapshot.observation_refused"), false);
});

test("W1-T19514: the symptom is still recorded when its failure occurs", (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), "rmd-observation-failure-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(createBoardSnapshotCache(root, "o", "r", { clock: fixedClock(start) }).commitClosed(rows), true);
  const events: Array<{ event: string; reason: unknown }> = [];
  const writer = createBoardSnapshotCache(root, "o", "r", {
    clock: fixedClock(start + 120_000), log: (event, extra) => events.push({ event, reason: extra?.reason }),
  });
  // A directory at the target makes the kernel reject publication, as a damaged cache directory can in production.
  fs.mkdirSync(boardObservationPath(root, "o", "r"));
  assert.equal(writer.commitClosed(rows), true, "the complete source read still succeeds");
  assert.deepEqual(events.filter(({ event }) => event === "board_snapshot.observation_refused"),
    [{ event: "board_snapshot.observation_refused", reason: "write_failed" }]);
  assert.deepEqual(fs.readdirSync(join(root, "state/cache/board")).filter((name) => name.includes(".tmp-")), []);
});


test("W1-T19514: a replacement during sidecar staging preserves the new certificate", (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), "rmd-observation-staging-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(createBoardSnapshotCache(root, "o", "r", { clock: fixedClock(start) }).commitClosed(rows), true);
  const stale = createBoardSnapshotCache(root, "o", "r", { clock: fixedClock(start + 240_000) });
  const other = createBoardSnapshotCache(root, "o", "r", { clock: fixedClock(start + 120_000) });
  const sidecar = boardObservationPath(root, "o", "r");
  let valid: string | undefined;
  let replaced = false;
  const sync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    sync(fd);
    if (replaced) return;
    replaced = true;
    assert.equal(other.commitIssues([]), true);
    assert.equal(other.commitClosed(rows), true);
    valid = fs.readFileSync(sidecar, "utf8");
  });
  assert.equal(stale.commitClosed(rows), true);
  assert.equal(replaced, true, "the replacement happened while the old certificate was staged");
  assert.equal(fs.readFileSync(sidecar, "utf8"), valid);
  assert.equal(stale.rows!().closedObservedAt, new Date(start + 240_000).toISOString());
  assert.deepEqual(fs.readdirSync(join(root, "state/cache/board")).filter((name) => name.includes(".tmp-")), []);
});

test("W1-T19514: a write-behind publication tracks the generation it can certify", async (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), "rmd-observation-behind-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = start;
  let published!: () => void;
  const done = new Promise<void>((resolve) => { published = resolve; });
  const cache = createBoardSnapshotCache(root, "o", "r", {
    clock: clockFromMillisFn(() => now), writeBehind: true,
    log: (event) => { if (event === "board_snapshot.committed") published(); },
  });
  assert.equal(cache.commitClosed(rows), true);
  await done;
  now += 120_000;
  assert.equal(cache.commitClosed(rows), true);
  const sidecar = boardObservationPath(root, "o", "r");
  assert.equal(JSON.parse(fs.readFileSync(sidecar, "utf8")).observedAt, new Date(now).toISOString());
  const other = createBoardSnapshotCache(root, "o", "r", { clock: fixedClock(now) });
  assert.equal(other.commitIssues([]), true);
  now += 120_000;
  assert.equal(cache.commitClosed(rows), true);
  assert.equal(fs.existsSync(sidecar), false, "the superseded write-behind cache creates no foreign certificate");
});
