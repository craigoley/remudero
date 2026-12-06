/**
 * W1-T16222: on 2026-12-06 84% of core's newest nightly archive (8.20 of 9.73 GB, 99,018 files) was unchanged since the
 * night before, yet only top-level ledger rotations were hard-linked, so each night copied about 10 GB and the free-space
 * check refused four nights running. Every file the newest archive holds at the same path, size and mtime is now linked;
 * a changed or new file, and the live ledger, are still copied.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { snapshotState } from "#src/lib/ledger.js";

test("W1-T16222 criterion 1: a snapshot hard-links every file unchanged since the newest archive and copies a changed, new or live-ledger file", (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), "rmd-w1-t16222-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const backups = join(root, "backups");
  const write = (rel: string, body: string) => {
    fs.mkdirSync(join(state, rel, ".."), { recursive: true });
    fs.writeFileSync(join(state, rel), body);
  };
  write("ledger.ndjson", '{"step":"run.start"}\n');
  write("inbox-proposals.json", '{"proposals":[]}\n');
  write("review-records/o/r/pr-1/aaaa.json", '{"verdict":"pass"}\n');
  write("cache/same-size.json", "AAAA\n");
  write("cache/grown.json", "x\n");
  const first = snapshotState(state, backups, { now: () => new Date("2026-12-05T04:00:00.000Z") });
  assert.deepEqual(first.linked, [], "nothing to link against on the first night");

  write("cache/grown.json", "xyz\n");
  write("cache/new.json", "{}\n");
  // the same size, rewritten later: a different mtime must be copied, never linked
  const later = new Date(Date.now() + 5_000);
  fs.writeFileSync(join(state, "cache/same-size.json"), "BBBB\n");
  fs.utimesSync(join(state, "cache/same-size.json"), later, later);
  fs.appendFileSync(join(state, "ledger.ndjson"), '{"step":"run.end"}\n');
  const second = snapshotState(state, backups, { now: () => new Date("2026-12-06T04:00:00.000Z") });

  const ino = (dir: string, rel: string) => fs.statSync(join(dir, rel)).ino;
  for (const rel of ["inbox-proposals.json", "review-records/o/r/pr-1/aaaa.json"]) {
    assert.ok(second.linked.includes(rel), `${rel} is linked`);
    assert.equal(ino(second.archiveDir, rel), ino(first.archiveDir, rel), `${rel} shares the previous archive's inode`);
  }
  for (const rel of ["cache/grown.json", "cache/new.json", "cache/same-size.json", "ledger.ndjson"]) {
    assert.equal(second.linked.includes(rel), false, `${rel} is copied`);
  }
  assert.equal(fs.readFileSync(join(second.archiveDir, "cache/same-size.json"), "utf8"), "BBBB\n");
  assert.equal(fs.readFileSync(join(second.archiveDir, "cache/grown.json"), "utf8"), "xyz\n");
  assert.equal(fs.readFileSync(join(second.archiveDir, "ledger.ndjson"), "utf8"), '{"step":"run.start"}\n{"step":"run.end"}\n');
  assert.equal(fs.readFileSync(join(first.archiveDir, "cache/grown.json"), "utf8"), "x\n", "the previous archive is untouched");
});
