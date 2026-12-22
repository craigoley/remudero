// W1-T17873: the board thread dropped its ops catalog every 120 s, before the next read had answered. Every task was
// recomputed without the ops tasks, then again with them, and between the two the board called the catalog unreadable.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serialize } from "node:v8";
import { createBoardSnapshotCache } from "#src/lib/board.js";
import { boardWorkerPass } from "#src/lib/board-worker.js";
import type { Clock } from "#src/lib/clock.js";
import { mergePlanBlobs, type Plan } from "#src/lib/plan.js";
import { planDestinationRepository } from "#src/lib/plan-destination.js";
import {
  BOARD_CATALOG_REFRESH_MS, BOARD_CATALOG_RENEW_LEAD_MS, createWorkerBoardCatalogClient, type BoardCatalogReply, type BoardCatalogRequest,
} from "#src/lib/serve-plan-reload.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const record = (id: string, title = "catalog fixture"): string => [`- id: ${id}`, `  title: ${title}`, "  repo: remudero", "  depends_on: []",
  "  type: implement", "  verify: auto", "  status: queued", "  attempts: 0", ""].join("\n");
const opsPlan = (...titles: string[]): Plan => mergePlanBlobs([{ label: "ops.yaml", text: titles.map((title, i) => record(`W1-T${50 + i}`, title)).join("") }]);

/** One board thread's catalog client and snapshot cache on a clock the test moves, with the parent's answers in the test's hand. */
function board(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "rmd-board-catalog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "plan"));
  const input = { planPath: join(root, "plan", "tasks.yaml"), ledgerPath: join(root, "ledger.ndjson"), inflightDir: join(root, "inflight") };
  writeFileSync(input.planPath, [1, 2, 3].map((n) => record(`W1-T${n}`)).join(""));
  writeFileSync(input.ledgerPath, JSON.stringify({ ts: "2026-12-22T10:00:00Z", task_id: "W1-T1", step: "run.start", run_id: "r1" }) + "\n");
  const select = (repository: string): void => writeFileSync(join(root, "plan-destination.json"), JSON.stringify({ repository, kinds: ["task"] }));
  select("fixture-private/ops");
  let ms = Date.parse("2026-12-22T10:00:00Z"), sequence = 0;
  const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
  const requests: BoardCatalogRequest[] = [];
  const client = createWorkerBoardCatalogClient(true, (request) => requests.push(request), clock);
  const packet = (payload: { plan?: Plan; reason?: string }, at = clock.iso()): BoardCatalogReply => {
    const bytes = serialize({ observedAt: at, ...payload }), buffer = new SharedArrayBuffer(bytes.length);
    Buffer.from(buffer).set(bytes);
    return { type: "ops_catalog_snapshot", version: 1, root, sequence: ++sequence, buffer, sha256: createHash("sha256").update(bytes).digest("hex"),
      selection: createHash("sha256").update(JSON.stringify(planDestinationRepository(root))).digest("hex") };
  };
  const asked: string[] = [];
  const github = fakeGitHub({ listMergedHeadBranches: () => [], listOpenHeadBranches: () => [], findMergedByHeadBranch: () => [],
    mergedTrailerLookup: () => (taskId: string) => { asked.push(taskId); return null; } });
  const cache = createBoardSnapshotCache();
  return {
    client, requests, packet, clock, select,
    wait: (by: number): void => { ms += by; },
    /** One projection: what it says of the catalog, and which tasks it recomputed. */
    pass: () => {
      asked.length = 0;
      const { opsCatalog, tasks } = boardWorkerPass(input, github, cache, client);
      return { outcome: opsCatalog?.outcome, observedAt: opsCatalog?.observedAt, tasks: tasks.length, recomputed: [...new Set(asked)].sort() };
    },
  };
}

const RENEW_AT = BOARD_CATALOG_REFRESH_MS - BOARD_CATALOG_RENEW_LEAD_MS;

test("W1-T17873 criterion 1: renewing an ops catalog that did not change recomputes no task", (t) => {
  const b = board(t);
  b.pass();
  b.client.accept(b.packet({ plan: opsPlan("one", "two") }));
  // W1-T1 is running, so its elapsed time is read again on every recompute; nothing else is.
  assert.deepEqual(b.pass().recomputed, ["W1-T1", "W1-T2", "W1-T3", "W1-T50", "W1-T51"], "the first catalog recomputes every task");
  for (let renewal = 1; renewal <= 3; renewal++) {
    b.wait(RENEW_AT);
    assert.deepEqual(b.pass().recomputed, [], `renewal ${renewal} is asked for`);
    assert.equal(b.requests.length, renewal + 1);
    b.wait(2_000);
    b.client.accept(b.packet({ plan: opsPlan("one", "two") }));
    const after = b.pass();
    assert.deepEqual([after.outcome, after.observedAt, after.tasks], ["ok", b.clock.iso(), 5], "the board dates the catalog by its last read");
    assert.deepEqual(after.recomputed.filter((id) => id !== "W1-T1"), [], `renewal ${renewal} is answered`);
  }
  b.wait(RENEW_AT);
  b.pass();
  b.client.accept(b.packet({ plan: opsPlan("one", "two, edited", "three") }));
  assert.deepEqual([b.pass().tasks, b.pass().outcome], [6, "ok"], "a catalog that did change is shown");
});

test("W1-T17873 criterion 2: while a renewal is on its way the board shows the last catalog it read, with the time it was read", (t) => {
  const b = board(t);
  assert.equal(b.pass().outcome, "unreadable", "nothing was read yet");
  const readAt = b.clock.iso(), first = b.packet({ plan: opsPlan("one") });
  b.client.accept(first);
  b.wait(RENEW_AT);
  for (let waited = RENEW_AT; waited < BOARD_CATALOG_REFRESH_MS; waited += 5_000) {
    assert.deepEqual([b.pass().outcome, b.pass().observedAt], ["ok", readAt], `${waited} ms after the read`);
    // The parent answers a renewal with the read it still holds; hearing it again does not make it newer.
    if (waited === RENEW_AT) b.client.accept(first);
    b.wait(5_000);
  }
  assert.equal(b.requests.length, 2, "one renewal is asked for, once");
  assert.equal(b.pass().outcome, "unreadable", "a renewal that never answers does not keep the old catalog alive");
});

test("W1-T17873 criterion 3: a changed selection or a failed renewal never shows an earlier catalog", (t) => {
  const b = board(t);
  b.pass();
  b.client.accept(b.packet({ plan: opsPlan("one") }));
  assert.deepEqual([b.pass().outcome, b.pass().tasks], ["ok", 4]);
  b.wait(RENEW_AT);
  b.pass();
  b.client.accept(b.packet({ reason: "read-error" }));
  assert.deepEqual([b.pass().outcome, b.pass().tasks], ["unreadable", 3], "a failed renewal ends the catalog at once");
  b.wait(RENEW_AT);
  b.pass();
  b.client.accept(b.packet({ plan: opsPlan("one") }));
  assert.deepEqual([b.pass().outcome, b.pass().tasks], ["ok", 4], "the next good read restores it");
  const late = b.packet({ plan: opsPlan("one") });
  b.select("fixture-private/other-ops");
  assert.deepEqual([b.pass().outcome, b.pass().tasks], ["unreadable", 3], "another selection starts with no catalog");
  b.client.accept(late);
  assert.equal(b.pass().outcome, "unreadable", "an answer for the earlier selection is refused");
});
