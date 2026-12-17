import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
  return { path, stage, worktree };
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

test("W1-T17184 criterion 4: the real union reader deduplicates a wide extract on disk", async (t) => {
  const { worktree } = fixture(t);
  const stateDir = mkdtempSync(join(tmpdir(), "rmd-ledger-extract-real-reader-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const rows = 20_000;
  const body = Array.from({ length: rows }, (_, n) => JSON.stringify(row(n))).join("\n") + "\n";
  writeFileSync(join(stateDir, "ledger.2026-12-16T12-00-00-000Z.ndjson"), `${body.split("\n").slice(0, 100).join("\n")}\n`);
  writeFileSync(join(stateDir, "ledger.ndjson"), body);

  let finished = false;
  let largestIndex = 0;
  const worktreePath = worktree;
  mkdirSync(worktreePath, { recursive: true });
  const monitor = (async () => {
    while (!finished) {
      for (const name of readdirSync(worktreePath, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
        if (!name.name.startsWith("rmd-ledger-exact-")) continue;
        const index = join(worktreePath, name.name, "seen.sqlite");
        if (existsSync(index)) largestIndex = Math.max(largestIndex, statSync(index).size);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  })();
  try {
    const staged = await stageLedgerEvidence({ stateDir, worktreePath, taskId: "W1-T1",
      spec: { steps: ["worker.attempt"], window_days: 1 }, nowMs: NOW });
    finished = true;
    await monitor;
    assert.equal(staged.rows, rows, "duplicate rows from the rotation are removed by the real union reader");
    assert.ok(largestIndex > 0, "the real openLedgerUnion built its temporary exact-dedupe index during the scan");
    assert.deepEqual(readdirSync(worktreePath).sort(), [".git", LEDGER_EVIDENCE_DIR].sort(),
      "the union removed its temporary index after staging");
    assert.equal(readFileSync(staged.rowsPath, "utf8").trimEnd().split("\n").length, rows);
  } finally {
    finished = true;
    await monitor;
  }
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
