import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { LEDGER_EVIDENCE_DIR, stageLedgerEvidence } from "#src/lib/ledger-evidence.js";
import { gitRepo } from "#test/helpers/git-repo.js";

// W1-T17184: the extract held every row in one array until the read ended, so a wide window rode on the worker's heap.

const NOW = Date.parse("2026-12-17T00:00:00.000Z");
const ROWS = 4_000;
const row = (i: number) => ({ ts: "2026-12-16T12:00:00.000Z", step: "worker.attempt", n: i, pad: "x".repeat(1_000) });

function fixture(t: { after: (fn: () => void) => void }) {
  const worktree = gitRepo({ kind: "ledger-extract-stream" }).dir;
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const path = join(worktree, LEDGER_EVIDENCE_DIR, "W1-T1.ledger.ndjson");
  const stage = (open: () => AsyncIterable<Record<string, unknown>>) => stageLedgerEvidence({ stateDir: "/none", worktreePath: worktree,
    taskId: "W1-T1", spec: { steps: ["worker.attempt"], window_days: 1 }, nowMs: NOW, open });
  return { path, stage };
}

test("W1-T17184 criterion 4: a ledger extract is on disk before its read ends, and holds every row in order", async (t) => {
  const { path, stage } = fixture(t);
  let midway = 0;
  const staged = await stage(async function* () {
    for (let i = 0; i < ROWS; i++) {
      if (i === ROWS - 1) midway = statSync(path).size;
      yield row(i);
    }
  });
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  assert.ok(midway > statSync(path).size / 2, `${midway} bytes were on disk before the last row`);
  assert.equal(staged.rows, ROWS);
  assert.deepEqual(lines.map((l) => JSON.parse(l).n), Array.from({ length: ROWS }, (_, i) => i));
});

test("W1-T17184 criterion 4: a read that fails part way leaves no partial extract", async (t) => {
  const { path, stage } = fixture(t);
  let seen = false;
  await assert.rejects(stage(async function* () {
    for (let i = 0; i < ROWS; i++) yield row(i);
    seen = existsSync(path);
    throw new Error("the archive is truncated");
  }), /the archive is truncated/);
  assert.equal(seen, true, "rows were on disk when the read failed");
  assert.equal(existsSync(path), false);
});
