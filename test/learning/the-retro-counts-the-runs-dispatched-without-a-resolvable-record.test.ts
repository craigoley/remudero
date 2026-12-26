// W1-T16481: the retro counts the runs whose dispatch.task_record row reads absent. A window holding no such row at
// all is unmeasured, never a clean zero.
import assert from "node:assert/strict";
import { test } from "node:test";

import { buildGather, renderGather } from "#src/lib/retro.js";

type Row = Record<string, unknown>;

const run = (runId: string, ts = "2026-12-22T00:00:00.000Z"): Row => ({
  run_id: runId, task_id: `T-${runId}`, step: "run.start", type: "implement", ts,
});
const mark = (runId: string, state: "present" | "absent", ts = "2026-12-22T00:01:00.000Z"): Row => ({
  run_id: runId, task_id: `T-${runId}`, step: "dispatch.task_record", state, delivery: "pointer", ts,
});

function gatherOf(rows: Row[], opts: { sinceTs?: string; maxRunsPerPass?: number } = {}) {
  return buildGather({ ledgerNdjson: rows.map((r) => JSON.stringify(r)).join("\n"), learningsMd: "", ...opts });
}

const reconLines = (rendered: string): string[] => rendered.split("\n").filter((l) => l.startsWith("RECON WITHOUT SPEC"));

test("the retro gather lists the runs dispatched without a resolvable record", () => {
  const gather = gatherOf([
    run("run-b"), mark("run-b", "absent"),
    run("run-c"), mark("run-c", "present"),
    run("run-a"), mark("run-a", "absent"),
  ]);
  assert.deepEqual(gather.reconWithoutSpec, { kind: "measured", runIds: ["run-a", "run-b"] });
  assert.deepEqual(reconLines(renderGather(gather)), ["RECON WITHOUT SPEC — 2: run-a, run-b"]);
});

test("a run with two absent rows is counted once in RECON WITHOUT SPEC", () => {
  const gather = gatherOf([run("run-a"), mark("run-a", "absent"), mark("run-a", "absent", "2026-12-22T00:02:00.000Z")]);
  assert.deepEqual(reconLines(renderGather(gather)), ["RECON WITHOUT SPEC — 1: run-a"]);
});

test("the retro gather reads RECON WITHOUT SPEC as unmeasured when no marker row exists", () => {
  const gather = gatherOf([run("run-a"), run("run-b")]);
  assert.deepEqual(gather.reconWithoutSpec, { kind: "unmeasured" });
  assert.deepEqual(reconLines(renderGather(gather)), ["RECON WITHOUT SPEC — unmeasured"]);
});

test("RECON WITHOUT SPEC reads none (0) only when a marker row exists and none is absent", () => {
  const gather = gatherOf([run("run-a"), mark("run-a", "present")]);
  assert.deepEqual(reconLines(renderGather(gather)), ["RECON WITHOUT SPEC — none (0)"]);
});

test("RECON WITHOUT SPEC counts only the runs this pass covers, so a deferred or consumed run is not read", () => {
  const rows = [
    run("run-old", "2026-12-01T00:00:00.000Z"), mark("run-old", "absent", "2026-12-01T00:01:00.000Z"),
    run("run-a"),
    run("run-later", "2026-12-23T00:00:00.000Z"), mark("run-later", "absent", "2026-12-23T00:01:00.000Z"),
  ];
  const gather = gatherOf(rows, { sinceTs: "2026-12-10T00:00:00.000Z", maxRunsPerPass: 1 });
  assert.deepEqual(reconLines(renderGather(gather)), ["RECON WITHOUT SPEC — unmeasured"]);
});

test("the retro gather's other lines are unchanged by the recon marker", () => {
  const rows = [run("run-a"), { run_id: "run-a", task_id: "T-run-a", step: "verdict", verdict: "failed", cost_usd: 1 }];
  const without = renderGather(gatherOf(rows));
  const marked = renderGather(gatherOf([...rows, mark("run-a", "absent")]));
  assert.deepEqual(reconLines(without), ["RECON WITHOUT SPEC — unmeasured"]);
  assert.deepEqual(reconLines(marked), ["RECON WITHOUT SPEC — 1: run-a"]);
  const others = (rendered: string): string[] => rendered.split("\n").filter((l) => !l.startsWith("RECON WITHOUT SPEC"));
  assert.deepEqual(others(marked), others(without));
});
