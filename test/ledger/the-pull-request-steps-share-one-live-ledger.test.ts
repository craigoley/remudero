/**
 * W1-T18978: THE PULL REQUEST STEPS SHARE ONE LIVE LEDGER.
 *
 * The step that builds the open pull request views and the step that arms a merge each read and parsed the whole live
 * ledger, and held those rows while they waited for GitHub. In the daemon both now read the rows the sweep already
 * holds, and those hold each equal text once. A process that keeps no shared rows still reads the file for one call.
 */
import assert from "node:assert/strict";
import fs, { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setFlagsFromString, writeHeapSnapshot } from "node:v8";

import { realArmDeps } from "#src/lib/arm-auto-merge.js";
import type { loadConfig } from "#src/lib/config.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { liveLedgerRowsNow, readLiveLedgerRows, sharedLiveLedgerRowsSize } from "#src/lib/live-ledger-tail.js";
import { readLedgerLines } from "#src/lib/status.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { buildOpenPrViews } from "#test/helpers/run-task-test.js"; // the shared run-task seam

// While V8 compiles a function to faster code it holds what that function last saw, the rows included, until that is done.
for (const flag of ["--no-opt", "--no-maglev"]) setFlagsFromString(flag);

type Row = Record<string, unknown>;
const HEAD = "a".repeat(40), URL = "https://github.com/o/r/pull/1";
const encode = (rows: readonly Row[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");
const at = (second: number) => new Date(Date.UTC(2026, 11, 25, 12, 0, second)).toISOString();
const failed = (second: number, unmet: string): Row => ({ ts: at(second), step: "review.posted", task_id: "W1-T1", pr_url: URL, pr_number: 1,
  head_sha: HEAD, state: "failure", unmet: [unmet], unmet_criteria: [unmet], reasons: [unmet] });
const fixRound = (second: number): Row => ({ ts: at(second), step: "fix.dispatch", task_id: "W1-T1", pr_url: URL, pr_number: 1, head_sha: HEAD, run_id: `fix-${second}` });

function fixture(t: TestContext) {
  const root = makeTempDir("one-live-ledger");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { root } as ReturnType<typeof loadConfig>;
  const ledger = ledgerPathFor(config);
  mkdirSync(dirname(ledger), { recursive: true });
  const plan = join(root, "plan", "tasks.yaml");
  mkdirSync(dirname(plan));
  writeFileSync(plan, "- id: W1-T1\n  title: fixture task\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  risk: medium\n  status: queued\n");
  const deps = {
    mainPlanPath: plan, requiredContexts: () => ["ci-gate"], readCiGateRequired: () => [],
    fetch: (args: string[]): unknown => {
      const endpoint = args[1] ?? "";
      if (endpoint.includes("state=open")) return [{ number: 1, html_url: URL, head: { ref: "run-W1-T1-1", sha: HEAD }, body: "Remudero-Task: W1-T1", state: "open" }];
      if (endpoint.includes("/files?")) return [{ filename: "src/example.ts" }];
      if (endpoint.endsWith("/pulls/1")) return { mergeable: true, mergeable_state: "clean" };
      if (endpoint.includes("/check-runs")) return { check_runs: [{ name: "ci-gate", status: "completed", conclusion: "success" }] };
      if (endpoint.endsWith("/status")) return { statuses: [{ context: "remudero-review", state: "failure" }] };
      throw new Error(`unexpected GitHub read: ${endpoint}`);
    },
  };
  return { root, ledger, view: () => buildOpenPrViews("o", "r", ledger, deps)[0]!, armRows: () => realArmDeps(() => config).ledgerLines() };
}

/** The bytes and whole-file reads `work` spends on `path`. */
function readsOf(t: TestContext, path: string, work: () => void): { bytes: number; whole: number } {
  const real = { openSync: fs.openSync, readSync: fs.readSync, readFileSync: fs.readFileSync };
  const open = new Set<unknown>();
  const spent = { bytes: 0, whole: 0 };
  const mocks = [
    t.mock.method(fs, "openSync", (...args: Parameters<typeof real.openSync>) => {
      const fd = Reflect.apply(real.openSync, fs, args);
      if (args[0] === path) open.add(fd); else open.delete(fd);
      return fd;
    }),
    t.mock.method(fs, "readSync", (...args: unknown[]) => {
      const n = Reflect.apply(real.readSync as (...a: unknown[]) => number, fs, args);
      if (open.has(args[0])) spent.bytes += n;
      return n;
    }),
    t.mock.method(fs, "readFileSync", (...args: Parameters<typeof real.readFileSync>) => {
      if (args[0] === path || open.has(args[0])) spent.whole++;
      return Reflect.apply(real.readFileSync, fs, args);
    }),
  ];
  syncBuiltinESMExports();
  try {
    work();
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
  return spent;
}

test("W1-T18978 criterion 1: both steps answer from the shared rows as from a read of their own, and change none", (t) => {
  const f = fixture(t);
  writeFileSync(f.ledger, encode([failed(1, "claim one"), fixRound(2), failed(3, "claim two")]));
  let own: { view: unknown; rows: unknown } | undefined;
  const alone = readsOf(t, f.ledger, () => { own = { view: f.view(), rows: f.armRows() }; });
  assert.ok(alone.bytes >= 2 * fs.statSync(f.ledger).size, "control: with no shared rows each step reads the file");
  assert.match(JSON.stringify(own!.view), /claim two/, "control: the view is told by the ledger");

  const shared = readLiveLedgerRows(f.ledger);
  Object.freeze(shared);
  for (const row of shared) Object.freeze(row);
  let together: typeof own;
  const spent = readsOf(t, f.ledger, () => { together = { view: f.view(), rows: f.armRows() }; });
  assert.deepEqual(spent, { bytes: 0, whole: 0 });
  assert.deepEqual(together, own);
  assert.equal((together!.rows as unknown[])[0], shared[0], "the arm step is given the sweep's own rows");
});

for (const keeps of [true, false]) {
  test(`W1-T18978 criterion 2: a row written during a pass reaches the next read, ${keeps ? "with" : "without"} shared rows`, (t) => {
    const f = fixture(t);
    writeFileSync(f.ledger, encode([failed(1, "claim one")]));
    if (keeps) readLiveLedgerRows(f.ledger);
    const before = f.armRows();
    assert.deepEqual([...before], [...readLedgerLines(f.ledger)]);
    appendFileSync(f.ledger, encode([failed(2, "claim two")]));
    assert.deepEqual([...f.armRows()], [...readLedgerLines(f.ledger)]);
    assert.match(JSON.stringify(f.view()), /claim two/);
    assert.equal(before.length, 1, "a step that is under way keeps the rows it began with");

    const last = JSON.stringify(failed(3, "claim three"));
    appendFileSync(f.ledger, last);
    assert.equal(f.armRows().length, 3, "a last line without its newline counts, as in a whole read");
    renameSync(f.ledger, `${f.ledger}.old`);
    assert.deepEqual([...f.armRows()], []);
    writeFileSync(f.ledger, encode([failed(4, "claim four")]));
    assert.deepEqual([...f.armRows()], [...readLedgerLines(f.ledger)], "after a rotation only the new file's rows");
  });
}

test("W1-T18978 criterion 2: a ledger that cannot be read holds no row for the arm step, as before", (t) => {
  const f = fixture(t);
  mkdirSync(f.ledger);
  assert.throws(() => liveLedgerRowsNow(f.ledger));
  assert.deepEqual(f.armRows(), []);
});

/** How many strings on the heap equal `text`, after a full collection. */
function heldCopies(text: string, dir: string): number {
  const path = writeHeapSnapshot(join(dir, "held.heapsnapshot"));
  const { snapshot, nodes, strings } = JSON.parse(readFileSync(path, "utf8")) as {
    snapshot: { meta: { node_fields: string[] } }; nodes: number[]; strings: string[] };
  rmSync(path);
  const name = strings.indexOf(text), width = snapshot.meta.node_fields.length;
  let held = 0;
  for (let i = snapshot.meta.node_fields.indexOf("name"); i < nodes.length; i += width) if (nodes[i] === name) held++;
  return held;
}

test("W1-T18978 criterion 3: the shared rows hold each equal text once, and the memory census is told their size", (t) => {
  const f = fixture(t), ROWS = 200;
  // Put together at run time, so the source text of this file is not counted.
  const text = ["the same long text", "in every row"].join(" ");
  const rows = (from: number) => encode(Array.from({ length: ROWS }, (_, n) => ({ ts: at(from + n), step: "sweep.disposed", reason: text, nested: [{ reason: text }] })));
  const none = sharedLiveLedgerRowsSize();
  writeFileSync(f.ledger, rows(0));
  const own = liveLedgerRowsNow(f.ledger);
  assert.ok(heldCopies(text, f.root) >= 2 * ROWS, "control: rows that are not shared hold it in every place");
  assert.equal(own.length, ROWS);
  assert.deepEqual(sharedLiveLedgerRowsSize(), none, "a read that is not kept is not counted");

  // Another text of the same length, so the rows above are not counted again.
  const kept = text.replace("same", "kept");
  writeFileSync(f.ledger, rows(1_000).replaceAll(text, kept));
  readLiveLedgerRows(f.ledger);
  const first = sharedLiveLedgerRowsSize();
  appendFileSync(f.ledger, rows(2_000).replaceAll(text, kept));
  assert.equal(readLiveLedgerRows(f.ledger).length, 2 * ROWS);
  assert.ok(heldCopies(kept, f.root) <= 2, "rows read later share the text of the rows before them");
  const second = sharedLiveLedgerRowsSize();
  assert.deepEqual([first.entries - none.entries, second.entries - none.entries], [ROWS, 2 * ROWS]);
  assert.ok(first.approx_bytes > none.approx_bytes && second.approx_bytes > first.approx_bytes);

  renameSync(f.ledger, `${f.ledger}.old`);
  readLiveLedgerRows(f.ledger);
  assert.deepEqual(sharedLiveLedgerRowsSize(), none, "a rotation lets go of the rows and of their texts");
});
