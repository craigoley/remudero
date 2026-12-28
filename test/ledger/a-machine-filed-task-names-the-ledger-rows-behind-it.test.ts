/**
 * W1-T19570: from 2026-12-24 to 12-28 the scout and the papercut gardener filed 52 tasks, and two of them named the ledger
 * rows behind them. A builder cannot read the state directory, so it declined the rest or was sent back for the rows.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { stageLedgerEvidence } from "#src/lib/ledger-evidence.js";
import { renderMachineShard } from "#src/lib/machine-filing.js";
import { papercutGardenSpec } from "#src/lib/papercuts.js";
import { loadPlanFromYaml, type Task } from "#src/lib/plan.js";
import { applyRedesignEdit } from "#src/lib/redesign-gardener.js";
import { scoutShard } from "#src/lib/scout-gardener.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-12-28T04:00:00Z");
const ID = "W1-T998570";
const REL = `plan/tasks.d/${ID}-fixture.yaml`;
const one = (text: string): Task => loadPlanFromYaml(text, REL).tasks[0]!;
const SYMPTOM = { step: "review.parse_failed", older: 2, newer: 3, total: 5 };

/** The record the real papercut gardener writes for runs reported on `days`. */
function papercut(t: TestContext, days: Record<string, string>): Task {
  const { dir: root } = ownedFixtureDir(t, "papercut-evidence");
  const workspace = { root, land: () => assert.fail("nothing lands here"), dispose: () => {} };
  const spec = papercutGardenSpec({ repoRoot: REPO_ROOT, stateDir: root, clock: fixedClock(NOW), openWorkspace: () => workspace, log: () => {} },
    { identifyTool: () => () => undefined, readOpsPlan: () => ({ outcome: "off" }), prepareMinter: () => () => ID });
  const finding = { tool: { name: "git", owner: "src/lib/worktree-git.ts" }, symptom: "wrong-answer" as const, fingerprint: "a".repeat(64),
    runs: new Map(Object.entries(days).map(([run, day]) => [run, { provider: "claude", day }])) };
  const actions = spec.candidates({ shadow: false, recurring: [finding], unshared: [], unfiled: [finding] }, () => 0);
  const drafted = spec.apply(workspace, { actions, acting: ["file-root-cause"] }, {}, [ID]);
  return one(readFileSync(join(root, drafted!.paths[0]!), "utf8"));
}

/** What the daemon would hand the builder of `task` from a ledger holding `rows`. */
async function staged(t: TestContext, task: Task, rows: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
  const { dir } = gitRepo({ scope: t, kind: "staged-evidence" });
  const { dir: stateDir } = ownedFixtureDir(t, "staged-evidence-state");
  writeLedger(rows, { dir: stateDir });
  const { rowsPath } = await stageLedgerEvidence({ stateDir, worktreePath: dir, taskId: task.id, spec: task.ledger_evidence!, nowMs: NOW });
  return readFileSync(rowsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
const at = (day: string) => `${day}T12:00:00.000Z`;

test("W1-T19570 criterion 1: a scout task hands its builder the rows of the step it was filed for", async (t) => {
  for (const files of [["src/lib/review.ts"], []]) {
    const shard = scoutShard({ ...SYMPTOM, files }, ID, [1, 5]);
    assert.equal(shard.refused, undefined);
    const task = one(shard.text);
    assert.deepEqual(task.ledger_evidence, { steps: ["review.parse_failed"], window_days: 7 });
    const rows = await staged(t, task, [
      { ts: at("2026-12-27"), step: "review.parse_failed", reason: "bad JSON at 12" },
      { ts: at("2026-12-27"), step: "review.posted" }, { ts: at("2026-12-01"), step: "review.parse_failed" }]);
    assert.deepEqual(rows.map(({ step, reason }) => [step, reason]), [["review.parse_failed", "bad JSON at 12"]]);
  }
  const day = { instance: "core", day: "2026-12-27", rows: 9, ends: 9, most: 9, subject: "W1-T1" };
  const repeat = { cause: "x", step: "daemon.sync_failed", ending: "timed out", limit: 6, days: [day, { ...day, instance: "site" }] };
  const task = one(scoutShard({ ...SYMPTOM, step: "daemon.sync_failed", files: ["src/lib/daemon.ts"], repeat }, ID, [5]).text);
  assert.deepEqual(task.ledger_evidence?.steps, ["daemon.sync_failed"]);
  assert.match(task.rationale ?? "", /this daemon's own; the rows of another daemon named above are not among them/);
});

test("W1-T19570 criterion 2: a papercut task hands its builder every row of the runs it cites, however old they are", async (t) => {
  const task = papercut(t, { "W1-T1-17": "2026-12-08", "W1-T2-18": "2026-12-27" });
  assert.deepEqual(task.ledger_evidence, { steps: [], run_ids: ["W1-T1-17", "W1-T2-18"], window_days: 28 }, "21 days, the part day counted whole, back to the oldest run, and a week to wait");
  const rows = await staged(t, task, [
    { ts: at("2026-12-08"), step: "worker.activity", run_id: "W1-T1-17", tool: "git" }, { ts: at("2026-12-27"), step: "verdict", run_id: "W1-T2-18" },
    { ts: at("2026-12-27"), step: "verdict", run_id: "W1-T3-19" }]);
  assert.deepEqual(rows.map((row) => [row.step, row.run_id]).sort(), [["verdict", "W1-T2-18"], ["worker.activity", "W1-T1-17"]]);
  assert.equal(papercut(t, { "W1-T1-17": "day unknown", "W1-T2-18": "day unknown" }).ledger_evidence?.window_days, 7);
});

test("W1-T19570 criterion 3: the rows a machine task names can be widened later by the redesign step", () => {
  const { text } = scoutShard({ ...SYMPTOM, files: ["src/lib/review.ts"] }, ID, [5]);
  const out = applyRedesignEdit(text, REL, { filesAdd: [], proofs: [], amendment: "Read the posted reviews too.", reason: "The rows of one step are too few.",
    ledgerEvidence: { steps: ["review.posted"], window_days: 14 } }, "0123456789abcdef", "2026-12-28");
  assert.ok("text" in out, JSON.stringify(out));
  assert.deepEqual(one(out.text).ledger_evidence, { steps: ["review.parse_failed", "review.posted"], window_days: 14 });
});

test("W1-T19570 criterion 4: a machine record whose filer names no rows is written as before", () => {
  const rendered = renderMachineShard({ taskId: ID, title: "Read the widened row", origin: "fix-lane:fixture", files: ["src/lib/machine-filing.ts"],
    acceptance: [{ claim: "the reader accepts the widened row", proof: `unit test: ${ID}: the reader accepts the widened row` }],
    invariants: { none: "the task adds a reader and changes no existing one" } });
  assert.equal(rendered.refused, undefined);
  assert.doesNotMatch(rendered.text, /ledger_evidence/);
  assert.match(rendered.text, /\n {2}type: implement\n {2}verify: human\n/);
});
