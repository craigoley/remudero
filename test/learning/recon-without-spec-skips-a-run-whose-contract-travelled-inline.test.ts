import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGather, renderGather } from "#src/lib/retro.js";

function check(marks: { id: string; state: string; delivery?: string }[], expected: string[]) {
  const rows = marks.flatMap(({ id, state, delivery }) => [
    { run_id: id, task_id: `T-${id}`, step: "run.start", type: "implement", ts: "2026-12-22T00:00:00.000Z" },
    { run_id: id, step: "dispatch.task_record", state, delivery, ts: "2026-12-22T00:01:00.000Z" },
  ]);
  const gather = buildGather({ ledgerNdjson: rows.map((row) => JSON.stringify(row)).join("\n"), learningsMd: "" });
  assert.deepEqual(gather.reconWithoutSpec, { kind: "measured", runIds: expected });
  const line = expected.length ? `RECON WITHOUT SPEC — ${expected.length}: ${expected.join(", ")}` : "RECON WITHOUT SPEC — none (0)";
  assert.deepEqual(renderGather(gather).split("\n").filter((line) => line.startsWith("RECON WITHOUT SPEC")), [line]);
}

test("W1-T19845 criterion 1: an absent row with inline delivery is not listed as recon without spec", () => {
  check([{ id: "inline", state: "absent", delivery: "inline" }], []);
});

test("W1-T19845 criterion 2: an absent row with pointer delivery is still listed as recon without spec", () => {
  check([{ id: "pointer", state: "absent", delivery: "pointer" }], ["pointer"]);
  check([{ id: "legacy", state: "absent" }], ["legacy"]);
});

test("W1-T19845 criterion 3: a present row is still not listed as recon without spec", () => {
  for (const delivery of ["pointer", "inline", undefined]) check([{ id: "present", state: "present", delivery }], []);
});

test("W1-T19845 criterion 4: a mixed window lists only the pointer-delivered absent run, with a count of one", () => {
  check([{ id: "inline", state: "absent", delivery: "inline" }, { id: "pointer", state: "absent", delivery: "pointer" }], ["pointer"]);
});
