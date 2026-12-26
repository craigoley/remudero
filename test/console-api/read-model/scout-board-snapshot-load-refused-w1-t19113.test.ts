import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { boardClosedCollectionPath, boardSnapshotPath, createBoardSnapshotCache } from "#src/lib/board-snapshot-cache.js";
import type { BoardPrRest } from "#src/lib/open-prs-rest.js";

const closed: BoardPrRest = {
  number: 1, url: "https://github.com/o/r/pull/1", state: "MERGED", headRefName: "branch",
  headRefOid: "sha-1", body: "", title: "Closed PR", updatedAt: "2026-12-21T00:00:00.000Z", autoMergeRequest: null,
};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-board-never-written-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const events: Array<{ event: string; reason: unknown }> = [];
  const open = () => createBoardSnapshotCache(root, "o", "r", {
    log: (event, extra) => events.push({ event, reason: extra?.reason }),
  });
  const refusals = () => events.filter((e) => e.event === "board_snapshot.load_refused").map((e) => e.reason);
  const data = boardSnapshotPath(root, "o", "r");
  const receipt = boardClosedCollectionPath(root, "o", "r");
  mkdirSync(dirname(data), { recursive: true });
  return { open, events, refusals, data, receipt };
}

test("W1-T19113: board_snapshot.load_refused no longer recurs", (t) => {
  const { open, events, refusals } = fixture(t);
  const first = open();
  assert.equal(first.closedSeed(), undefined, "no seed, so the caller still walks the whole board");
  assert.equal(first.issueSeed(), undefined);
  assert.deepEqual(events, [], "a repository nothing has written a snapshot for refuses no load");

  assert.equal(first.commitClosed([closed]), true);
  first.recordClosedAttempt?.({ ok: true, persisted: true });
  assert.deepEqual(open().closedSeed(), new Map([[closed.number, closed]]));
  assert.deepEqual(refusals(), []);
});

test("W1-T19113: the symptom is still recorded when its failure occurs", (t) => {
  const { open, refusals, data } = fixture(t);
  const writer = open();
  assert.equal(writer.commitClosed([closed]), true);
  writer.recordClosedAttempt?.({ ok: true, persisted: true });

  unlinkSync(data);
  open();
  writeFileSync(data, "not json\n");
  open();
  assert.deepEqual(refusals(), ["missing", "invalid_json"]);
});

test("W1-T19113: a snapshot path that cannot be examined is still recorded", (t) => {
  const { open, refusals, data } = fixture(t);
  symlinkSync(basename(data), data);
  open();
  assert.deepEqual(refusals(), ["missing"]);
});

test("W1-T19113: a receipt that cannot be examined does not pass for a repository never written", (t) => {
  const { open, refusals, receipt } = fixture(t);
  symlinkSync(basename(receipt), receipt);
  open();
  assert.deepEqual(refusals(), ["missing"]);
});
