// W1-T17872: every board projection copied the whole merged pull request list, bodies included, to the board thread, and
// then posted it back to serve's main thread to look up an index held under the parent's own array, which a copy never is.
// The parent now answers with the rows that changed, and the thread builds and holds the index of the list it has.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serialize } from "node:v8";
import { MessageChannel } from "node:worker_threads";
import { createBoardSnapshotCache, type BoardSnapshot } from "#src/lib/board.js";
import {
  boardWorkerPass, createBoardProjectionWorker, createMergedRowsHolder, createMergedRowsSender, holdProseIndex, projectionGithub,
  type MergedRowsReply,
} from "#src/lib/board-worker.js";
import { indexProseNamedTaskIds, type PrRef } from "#src/lib/status.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const pr = (number: number, body = `Builds W1-T${number}\nRemudero-Task: W1-T${number}\n${"text ".repeat(400)}`): PrRef => ({
  number, url: `https://github.com/o/r/pull/${number}`, state: "MERGED", title: `fix: part ${number}`, headRefName: `run-W1-T${number}-1`, body,
});
const copy = <T>(value: T): T => structuredClone(value);

/** The two halves joined as the thread joins them, every reply a copy, with the size of each. */
function joined(read: () => PrRef[] | null) {
  const sender = createMergedRowsSender(read);
  const replies: Array<MergedRowsReply | null> = [];
  const drop = { next: false };
  const list = createMergedRowsHolder((held) => {
    const reply = copy(sender(copy(held)));
    replies.push(reply);
    if (drop.next) { drop.next = false; throw new Error("board GitHub fact timed out"); }
    return reply;
  });
  return { list, replies, drop };
}

test("W1-T17872 criterion 1: a projection copies only the merged pull requests that changed", () => {
  let rows = Array.from({ length: 500 }, (_, i) => pr(1000 - i));
  // A gateway builds new row objects on every read, so only their values can say that nothing changed.
  const { list, replies } = joined(() => rows.map((row) => ({ ...row })));
  const first = list()!;
  assert.equal(replies[0]!.changed.length, 500, "the first projection has nothing to add to");
  assert.equal(list(), first, "an unchanged list is the same array");
  assert.equal(replies[1]!.changed.length, 0);
  assert.ok(serialize(replies[1]).length < 200, `an unchanged list costs ${serialize(replies[1]).length} bytes`);
  rows = [pr(1001), ...rows];
  assert.deepEqual(list(), rows);
  assert.deepEqual(replies[2]!.changed.map((row) => row.number), [1001], "one merge sends one row");
  rows = rows.map((row) => (row.number === 700 ? pr(700, "edited") : row));
  assert.deepEqual(list(), rows);
  assert.deepEqual(replies[3]!.changed.map((row) => row.number), [700], "one edited body sends one row");
});

test("W1-T17872 criterion 2: the board thread holds the list the gateway answers, through every change and a lost reply", () => {
  let seed = 17872;
  const random = (n: number): number => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  let rows: PrRef[] | null = [pr(1), pr(2), pr(3)];
  const { list, drop } = joined(() => rows);
  let lost = 0;
  for (let step = 0, next = 4; step < 600; step++) {
    const now: PrRef[] = rows ?? [pr(next++)];
    const at = random(Math.max(1, now.length));
    rows = [
      () => [pr(next++, "b"), ...now],
      () => now.filter((_, i) => i !== at),
      () => now.map((row, i) => (i === at ? { ...row, body: `edit ${step}` } : row)),
      () => now.map((row, i) => { if (i !== at) return row; const { title: _title, ...rest } = row; return rest as PrRef; }),
      () => [...now].reverse(),
      () => now,
      () => (now.length > 0 ? [...now, now[0]!] : now),
      () => now.filter((row, i) => now.findIndex((other) => other.number === row.number) === i),
      () => null,
    ][random(9)]!();
    if (random(5) === 0) { drop.next = true; lost++; assert.throws(() => list(), /timed out/); }
    assert.deepEqual(list(), rows, `step ${step}`);
  }
  assert.ok(lost > 50, `${lost} replies were lost`);
  const stray = createMergedRowsHolder(() => ({ version: 2, base: 1, order: Int32Array.of(1), changed: [] }));
  assert.throws(() => stray(), /does not hold/, "changes to a list it never had are refused");
});

test("W1-T17872 criterion 3: the parent is never asked for the prose index of a copy, and the board is the one computed in-process", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-board-merged-rows-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "plan"));
  const planPath = join(root, "plan", "tasks.yaml"), ledgerPath = join(root, "ledger.ndjson"), inflightDir = join(root, "inflight");
  writeFileSync(planPath, [1, 2, 3].flatMap((n) => [`- id: W1-T${n}`, `  title: merged rows fixture ${n}`, "  repo: remudero", "  depends_on: []",
    "  type: implement", "  verify: auto", "  status: queued", "  attempts: 0"]).join("\n") + "\n");
  let row = 0;
  const append = (): void => writeFileSync(ledgerPath, JSON.stringify({ ts: `2026-12-22T10:00:0${row++}Z`, step: "fixture.row" }) + "\n", { flag: "a" });
  append();
  const merged = [pr(1), { ...pr(9), body: "Mentions W1-T2 only", headRefName: "claude/other" }];
  let indexAsks = 0;
  const facts = () => fakeGitHub({
    listMergedHeadBranches: () => merged.map((x) => ({ ...x })), listOpenHeadBranches: () => [], findMergedByHeadBranch: () => [],
    changedFiles: () => ["src/a.ts"],
  });
  const github = { ...facts(), mergedProseIndex: () => { indexAsks++; return undefined; } };
  const passes: string[] = [];
  const worker = createBoardProjectionWorker(github, { planPath, ledgerPath, inflightDir }, { intervalMs: 50, onSnapshot: (identity) => { passes.push(identity); append(); } });
  t.after(() => worker.stop());
  worker.start();
  const deadline = Date.now() + 20_000;
  while (passes.length < 4 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  const state = worker.current();
  assert.equal(state.state, "ready", JSON.stringify(state));
  assert.ok(passes.length >= 4, `${passes.length} projections`);
  assert.equal(indexAsks, 0);
  const here = boardWorkerPass({ planPath, ledgerPath, inflightDir }, facts(), createBoardSnapshotCache());
  const threaded = (state as { snapshot: BoardSnapshot }).snapshot;
  assert.deepEqual(threaded.tasks, copy(here.tasks));
  assert.ok(JSON.stringify(here.tasks).includes("/pull/9"), "the fixture reaches the prose index");
});

test("W1-T17872 criterion 3: the thread's prose index is built once per list, and an older parent is still asked for the whole list", () => {
  const index = holdProseIndex(), rows = [pr(1), pr(2)];
  const first = index(rows);
  assert.deepEqual(first, indexProseNamedTaskIds(rows));
  assert.equal(index(rows), first, "the same array is not scanned again");
  assert.notEqual(index([pr(3)]), first);
  const { port1, port2 } = new MessageChannel();
  const input = { kind: "remudero-board-projection" as const, planPath: "", ledgerPath: "", inflightDir: "", methods: ["listMergedHeadBranches"],
    replyPort: port2, signal: new SharedArrayBuffer(4), intervalMs: 1, delayMs: 0 };
  try {
    for (const sendsMergedRowChanges of [true, undefined]) {
      const facade = projectionGithub({ ...input, sendsMergedRowChanges });
      assert.equal(typeof facade.listMergedHeadBranches, "function");
      assert.deepEqual(facade.mergedProseIndex!(rows), first);
    }
  } finally { port1.close(); port2.close(); }
});
