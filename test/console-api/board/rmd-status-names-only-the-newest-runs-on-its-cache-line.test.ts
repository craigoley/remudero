import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildStatusBoard, renderStatusBoardText } from "#src/lib/status-board.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

function board(t: TestContext, ids: string[]) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}status-cache-newest-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ts = "2026-12-30T00:00:00.000Z";
  const lines = ids.flatMap((run_id, i) => [
    { ts, step: "run.start", run_id, task_class: i < 20 ? "src" : "docs" },
    { ts, step: "implement.done", run_id, model: "sonnet", effort: "high",
      tokens: { cacheRead: i < 20 ? 0 : 100, input: i < 20 ? 100 : 0, cacheCreation: 0 } },
  ]);
  return buildStatusBoard(root, join(root, "ledger.ndjson"), {
    queryService: () => ({ running: false, pid: null }),
    repoDir: root,
    now: () => Date.parse(ts),
    readLedger: () => lines,
    resolveOriginMainSha: () => undefined,
    isPidAlive: () => false,
  });
}

const ids = Array.from({ length: 30 }, (_, i) => `${i % 2 ? "A" : "Z"}-${1798588800000 + i}`);
const figure = "100.0% (coverage 100%)";

test("W1-T19329 criterion 1: the cache line names ten runs and counts the rest", (t) => {
  const model = board(t, ids);
  const line = renderStatusBoardText(model).split("\n").find((s) => s.startsWith("by run  :"));
  assert.equal(line, `by run  : ${ids.slice(-10).reverse().map((id) => `${id}=${figure}`).join(", ")}, and 20 more`);
});

test("W1-T19329 invariant: the overall and by-class figures count every run", (t) => {
  const model = board(t, ids);
  const before = JSON.stringify(model);
  const text = renderStatusBoardText(model);
  assert.match(text, /overall : 33\.3% \(coverage 100%\)/);
  assert.match(text, /by class: docs=100\.0% \(coverage 100%\), src=0\.0% \(coverage 100%\)/);
  assert.match(text, /, and 20 more/);
  assert.equal(JSON.stringify(model), before);
  const totals = JSON.parse(before).cacheHit.totals;
  assert.deepEqual(Object.keys(totals.byRun), ids);
  assert.deepEqual(totals.byClass.src, { cacheRead: 0, input: 2000, cacheCreation: 0, callLines: 20, coveredLines: 20 });
  assert.deepEqual(totals.byClass.docs, { cacheRead: 1000, input: 0, cacheCreation: 0, callLines: 10, coveredLines: 10 });
});

test("cache run ordering is numeric, with missing timestamps last and stable ties", (t) => {
  const model = board(t, ["0-legacy", "A-9", "Z-10", "B-10", "another-legacy"]);
  const line = renderStatusBoardText(model).split("\n").find((s) => s.startsWith("by run  :"));
  const zero = "0.0% (coverage 100%)";
  assert.equal(line, `by run  : ${["B-10", "Z-10", "A-9", "0-legacy", "another-legacy"].map((id) => `${id}=${zero}`).join(", ")}`);
});

test("cache run line adds no omission suffix at exactly ten runs", (t) => {
  const model = board(t, ids.slice(0, 10));
  const line = renderStatusBoardText(model).split("\n").find((s) => s.startsWith("by run  :"));
  assert.equal(line, `by run  : ${ids.slice(0, 10).reverse().map((id) => `${id}=0.0% (coverage 100%)`).join(", ")}`);
});
