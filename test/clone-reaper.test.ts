import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import * as cloneReaper from "#src/lib/clone-reaper.js";

test("W1-T18235: the clone module exports only the open-files check", () => {
  assert.deepEqual(Object.keys(cloneReaper).sort(), ["defaultOpenFileCount", "defaultOpenFileCountAsync"]);
});

test("liveness lock: the REAL lsof probe sees a live holder, and reports none once released", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rmd-open-files-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fd = openSync(join(dir, "held.txt"), "w");
  try {
    assert.ok(cloneReaper.defaultOpenFileCount(dir) > 0);
  } finally {
    closeSync(fd);
  }
  assert.equal(cloneReaper.defaultOpenFileCount(dir), 0);
});
