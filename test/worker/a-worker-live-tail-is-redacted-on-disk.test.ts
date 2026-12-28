import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  buildWorkerStateSensor,
  WORKER_TAIL_MAX_BYTES,
  WORKER_TAIL_MAX_LINES,
} from "#test/helpers/run-task-test.js";

function liveTail(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-worker-live-tail-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runId = "fixture-run";
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const tailPath = join(root, "state", "runs", `${runId}.tail`);
  const sensor = buildWorkerStateSensor({ root, runId, taskId: "fixture-task", ledgerPath });
  return {
    ledgerPath,
    tailPath,
    observe: (text: string) => sensor.observer({ kind: "working", tsMs: 0, text }),
  };
}

test("writeWorkerTailBestEffort keeps a bearer token off disk", (t) => {
  const { observe, tailPath } = liveTail(t);
  observe(["sending Bearer", "fake-bearer-credential\nAPI_KEY"].join(" ") + "=" + "fake-api-credential");
  observe("worker finished");

  assert.equal(
    readFileSync(tailPath, "utf8"),
    "sending Bearer <redacted>\nAPI_KEY=<redacted>\nworker finished\n",
  );
});

test("the live tail sheds its oldest lines past the line cap", (t) => {
  const { observe, tailPath } = liveTail(t);
  const lines = Array.from({ length: WORKER_TAIL_MAX_LINES + 2 }, (_, i) => `worker line ${i}`);
  observe(lines.join("\n"));

  const written = readFileSync(tailPath, "utf8");
  assert.equal(written.split("\n").length, WORKER_TAIL_MAX_LINES + 1);
  assert.equal(written, lines.slice(2).join("\n") + "\n");
});

test("the live tail sheds its oldest lines when redaction pushes it past the byte cap", (t) => {
  const { observe, tailPath } = liveTail(t);
  const newest = "API_KEY=x";
  observe("x".repeat(WORKER_TAIL_MAX_BYTES - Buffer.byteLength(`\n${newest}\n`)));
  observe(newest);

  const written = readFileSync(tailPath, "utf8");
  assert.ok(Buffer.byteLength(written) <= WORKER_TAIL_MAX_BYTES);
  assert.equal(written, "API_KEY=<redacted>\n");
});

test("a worker tail that cannot be written never fails the run", (t) => {
  const { ledgerPath, observe, tailPath } = liveTail(t);
  mkdirSync(tailPath, { recursive: true });

  assert.doesNotThrow(() => observe("worker still running"));
  assert.match(readFileSync(ledgerPath, "utf8"), /"step":"worker\.state"/);
});
