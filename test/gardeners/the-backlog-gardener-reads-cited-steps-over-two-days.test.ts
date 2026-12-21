import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { applyBacklogActions, backlogGardenSpec, backlogInventory, BACKLOG_CLASS_VALUE_STEP, type BacklogSources } from "#src/lib/backlog-gardener.js";
import { fixedClock } from "#src/lib/clock.js";
import { readLedgerUnionRecordsSync, realLedgerFs } from "#src/lib/ledger-union.js";
import { PR_OPEN_SATISFIED_BY_MAIN_STEP } from "#src/lib/pr-open.js";
import type { Task } from "#src/lib/plan.js";
import { deriveTaskClass } from "#src/lib/task-class.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const HOUR = 3_600_000;
const at = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
const symptom = (hours: number, step = "merge.refused") => ({ ts: at(hours), step });

function world(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "backlog-two-days");
  const stateDir = join(root, "state");
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  const task: Task = { id: "W1-T1", title: "fix merge.refused", repo: "remudero", depends_on: [],
    type: "implement", verify: "auto", risk: "low", status: "queued", attempts: 0, files: ["src/x.ts"] };
  const rel = "plan/tasks.d/W1-T1.yaml";
  const shards = new Map([[task.id, rel]]);
  writeFileSync(join(root, rel), "- id: W1-T1\n  title: fix merge.refused\n  status: queued\n");
  const overrides: Partial<BacklogSources> = {
    plan: () => ({ open: [task], all: [task], shards }), history: () => [], mergedLastDay: () => 2,
    proofsHolding: () => new Set(), fileExists: () => true,
  };
  const deps = { repoRoot: root, stateDir, clock: fixedClock(NOW), log: () => {},
    openWorkspace: () => { throw new Error("unexpected workspace"); } };
  return { root, stateDir, task, rel, shards, overrides, deps, pass: () => backlogGardenSpec(deps, overrides).inventory() };
}

test("a second backlog pass opens no archive older than two days even when the cited steps change", (t) => {
  const w = world(t);
  writeLedger([symptom(1), symptom(2, "pr.opened")], { dir: w.stateDir, rotations: [
    { at: at(72), gz: true, rows: [symptom(73), symptom(74, "pr.opened")] },
    { at: at(24), rows: [symptom(30), symptom(31, "pr.opened")] },
  ] });
  const opened: string[] = [];
  const read = realLedgerFs.readFileSync;
  t.mock.method(realLedgerFs, "readFileSync", (path: string) => { opened.push(path); return read(path); });
  assert.equal(w.pass().candidates.length, 1);
  const old = join(w.stateDir, `ledger.${at(72).replace(/[:.]/g, "-")}.ndjson.gz`);
  assert.ok(opened.includes(old), "cold historical read really opens the old archive");
  opened.length = 0;
  w.task.title = "fix pr.opened";
  const second = w.pass();
  assert.ok(opened.includes(join(w.stateDir, "ledger.ndjson")), "positive control: second pass reads live rows");
  assert.ok(opened.some((path) => path.endsWith(".ndjson") && path !== join(w.stateDir, "ledger.ndjson")), "in-window archive is opened");
  assert.equal(opened.filter((path) => path === old).length, 0);
  assert.deepEqual(second.candidates[0]!.evidence.symptoms, [{ step: "pr.opened", recent: 1, previousDay: 1 }]);
  opened.length = 0;
  assert.equal(w.pass().candidates.length, 1);
  assert.equal(opened.filter((path) => path === old).length, 0, "unchanged citations also reuse the digest");
});

test("a cited symptom bands a task the same from two days of rows as from the whole history", (t) => {
  const w = world(t);
  const ledger = writeLedger([], { dir: w.stateDir, rotations: [
    { at: at(72), gz: true, rows: [symptom(73), symptom(74)] },
    { at: at(24), rows: [symptom(48), symptom(30)] },
  ] });
  for (const [recent, expected] of [[0, 4], [1, 3], [4, 2]] as const) {
    if (recent > 0) ledger.append([symptom(recent)]);
    if (recent === 4) ledger.append([symptom(2), symptom(3)]);
    const bounded = w.pass().candidates[0]!;
    const whole = backlogInventory({ repoRoot: w.root, clock: w.deps.clock, ...w.overrides,
      ledger: () => readLedgerUnionRecordsSync(w.stateDir, { refuseIncomplete: true }).rows } as BacklogSources).candidates[0]!;
    assert.deepEqual(bounded.disposition, { kind: "band", band: expected });
    assert.deepEqual(bounded.disposition, whole.disposition);
    assert.deepEqual(bounded.evidence, whole.evidence);
    assert.deepEqual(bounded.evidence.symptoms, [{ step: "merge.refused", recent: recent === 4 ? 4 : recent, previousDay: 2 }]);
    assert.equal("earlier" in bounded.evidence.symptoms[0]!, false);
  }
  const current = w.pass().candidates[0]!;
  const { signature, ...facts } = current.evidence;
  const legacy = { ...facts, symptoms: facts.symptoms.map((s) => ({ ...s, earlier: 4 })) };
  const oldSignature = createHash("sha256").update(JSON.stringify(legacy)).digest("hex").slice(0, 16);
  assert.notEqual(signature, oldSignature, "dropping earlier changes the evidence signature once");
  applyBacklogActions(w.root, w.shards, [current], new Date(NOW));
  const placed = readFileSync(join(w.root, w.rel), "utf8").replace(signature, oldSignature);
  writeFileSync(join(w.root, w.rel), placed);
  w.task.priority = 2;
  assert.deepEqual(w.pass().candidates, [], "an unchanged band with the old signature is not placed again");
  assert.equal(readFileSync(join(w.root, w.rel), "utf8"), placed);
});

test("an old satisfied-by-main row still retires its task and an old class value is still found", (t) => {
  const w = world(t);
  writeLedger([symptom(1)], { dir: w.stateDir, rotations: [
    { at: at(72), gz: true, rows: [
      { ts: at(74), step: BACKLOG_CLASS_VALUE_STEP, task_class: deriveTaskClass(w.task), mean: 0.7, attempts: 9 },
      { ts: at(73), step: PR_OPEN_SATISFIED_BY_MAIN_STEP, task_id: w.task.id,
        branch: "run-W1-T1-1797784335686", head_sha: "a".repeat(40), changed_files: ["test/x.test.ts"] },
    ] },
  ] });
  for (let pass = 0; pass < 2; pass++) {
    const action = w.pass().candidates[0]!;
    assert.deepEqual(action.disposition, { kind: "retire", retirement: "closed" });
    assert.deepEqual(action.evidence.classValue, { mean: 0.7, attempts: 9 });
    assert.equal(action.evidence.satisfiedByMain?.branch, "run-W1-T1-1797784335686");
    assert.equal("earlier" in action.evidence.symptoms[0]!, false);
  }
});

test("an unreadable archive in reach still refuses the backlog pass", (t) => {
  for (const age of [30, 72]) {
    const w = world(t);
    writeLedger([symptom(1)], { dir: w.stateDir });
    const archive = join(w.stateDir, `ledger.${at(age).replace(/[:.]/g, "-")}.ndjson.gz`);
    writeFileSync(archive, "not gzip");
    assert.throws(w.pass, /backlog gardener: incomplete ledger union/);
  }
});
