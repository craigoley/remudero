import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixPromptLessonWorkerArgs } from "#src/cli/commands/fix.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import type { FixPromptLessonState } from "#src/lib/experiment-promotion.js";
import { fixLaneGardenSpec } from "#src/lib/fix-lane-gardener.js";
import { fixTranscriptsFromLedger, reflectOnTranscripts, splitHeldOut } from "#src/lib/prompt-evolution.js";
import { renderFixPrompt } from "#src/lib/prompt-render.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { taskArmWithheld } from "#src/lib/task-arm.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const DAY = 86_400_000;
const START = Date.UTC(2026, 11, 19, 12);
const MODEL = "gpt-6.2-sol";
const REPO = "acme/remudero";
const LESSON_FILE = "fix-prompt-lessons.json";
const ASSIGNMENT = "fix.prompt_lesson_assignment";
const BASE = renderFixPrompt({
  task: { id: "W1-T14151", title: "A fix round", files: ["src/example.ts"] },
  branch: "example", round: 1, evidence: { ciFailures: [{ name: "typecheck", logTail: "a failed typecheck" }] },
});
const CONTROL = Array.from({ length: 80 }, (_, i) => `W1-T${30000 + i}`).filter(withheld);
const TREATMENT = Array.from({ length: 80 }, (_, i) => `W1-T${31000 + i}`).filter(id => !withheld(id));

function withheld(taskId: string): boolean {
  return taskArmWithheld({ taskId, unit: "fix-prompt-lesson", share: 0.5, epoch: "fix-prompt-lesson-v1" });
}

function fixture(t: TestContext, reason = "fix-round-test-deletion: the round deletes test files its answered review evidence does not name: test/example.test.ts") {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}fix-prompt-canary-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "plan"));
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  const records: LedgerRecord[] = Array.from({ length: 24 }, (_, index) => {
    const task_id = `W1-T${40000 + index}`;
    const round_id = `train-${index}`;
    const ts = fixedClock(START - 1_000).iso();
    return [
      { step: "fix.commit_refused", task_id, round_id, ts, reason },
      { step: "fix.done", task_id, round_id, ts, provider: "cash", selected_model: MODEL, subtype: "commit_refused" },
    ];
  }).flat();
  const events: LedgerRecord[] = [];
  let now = START;
  const clock = { now: () => now, iso: () => fixedClock(now).iso(), date: () => new Date(now) };
  const log = (step: string, fields?: Record<string, unknown>) => {
    const row = { step, ts: clock.iso(), ...fields };
    events.push(row);
    records.push(row);
  };
  const path = join(root, LESSON_FILE);
  const spec = fixLaneGardenSpec({ repoRoot: root, stateDir: root, clock, log,
    openWorkspace: () => assert.fail("offline scoring must not open a worker workspace"),
  }, { owner: "acme", repo: "remudero", ledgerRecords: () => records,
    planState: () => ({ tasks: [] }), interventions: () => ({ ok: true, interventions: [] }), prOutcomes: () => new Map(),
    mintTaskId: () => assert.fail("scoring lessons must not file a task"),
  });
  const pass = () => spec.inventoryAsync!();
  let round = 0;
  const send = async (taskId: string, model: string, outcome?: "green" | "red" | "refused") => {
    const roundId = `round-${++round}`;
    const args: SpawnWorkerArgs = {
      taskId, cwd: REPO_ROOT, prompt: BASE, settingsFile: "", permissionMode: "bypassPermissions",
      providerRouting: {
        spawnOpenWeight: async (request) => ({ text: request.prompt }) as WorkerResult,
      },
    };
    const routed = fixPromptLessonWorkerArgs(args, { stateDir: root, repo: REPO, roundId, clock, log });
    const result = await routed.providerRouting!.spawnOpenWeight!({ cwd: args.cwd, settingsFile: "", prompt: args.prompt,
      permissionMode: args.permissionMode, workerHome: root }, { root } as Config, { model, effort: "low" });
    if (outcome) {
      const pushed_head_sha = outcome === "refused" ? undefined : `head-${roundId}`;
      log("fix.done", { round_id: roundId, task_id: taskId, selected_model: model, pushed_head_sha,
        subtype: outcome === "refused" ? "commit_refused" : "success" });
      if (outcome === "refused") log("fix.commit_refused", { round_id: roundId, task_id: taskId, reason });
      log("fix.learnings_outcome", { round_id: roundId, task_id: taskId, pushed_head_sha,
        outcome: outcome === "refused" ? "no_push" : outcome });
    }
    return result.text;
  };
  return { pass, send, records, events, state: (): FixPromptLessonState => JSON.parse(readFileSync(path, "utf8")),
    breakLessonState: () => writeFileSync(path, "{ invalid", "utf8"),
    advance: (ms = DAY) => { now += ms; } };
}

test("a malformed lesson state is logged and does not stop the gardener pass", async t => {
  const f = fixture(t);
  f.breakLessonState();

  const inventory = await f.pass();

  assert.ok(inventory);
  const failure = f.events.find(row => row.step === "prompt_evolution.shadow" && row.assessment === "promotion");
  assert.equal(typeof failure?.reason, "string");
  assert.match(String(failure?.reason), /JSON/);
});

test("W1-T14151 criterion 1: a held-out winner gets a task-keyed canary for its own model", async t => {
  const f = fixture(t);
  await f.pass();
  assert.equal(f.state().lessons[0]?.promotion.state, "canary");
  const transcripts = fixTranscriptsFromLedger(f.records, () => undefined).transcripts;
  const { train, heldOut } = splitHeldOut(transcripts, "fix-lane-prompt-shadow-v1");
  assert.equal(reflectOnTranscripts(train)[0]?.count, train.length);
  const scored = f.events.find(row => row.step === "prompt_evolution.shadow" && row.assessment === "promotion");
  assert.equal(scored?.cost_usd, 0);
  const scores = scored?.held_out_scores as Array<{ overall: { scored: number; passed: number } }>;
  assert.deepEqual(scores.map(({ overall }) => overall), [
    { scored: heldOut.length, passed: 0, passRate: 0 },
    { scored: heldOut.length, passed: heldOut.length, passRate: 1 },
  ]);
  f.advance();
  assert.match(await f.send(TREATMENT[0]!, MODEL), /Keep existing test files/);
  assert.match(await f.send(TREATMENT[0]!, MODEL), /Keep existing test files/);
  assert.equal(await f.send(TREATMENT[0]!, "gpt-6-luna"), BASE);
  assert.equal(await f.send(CONTROL[0]!, MODEL), BASE);
  const assignments = f.events.filter(row => row.step === ASSIGNMENT);
  assert.deepEqual(assignments.map(row => [row.task_id, row.model, row.arm]), [
    [TREATMENT[0], MODEL, "lesson"], [TREATMENT[0], MODEL, "lesson"], [CONTROL[0], MODEL, "control"],
  ]);
});

test("W1-T14151 criterion 2: the control receives the original prompt byte for byte", async t => {
  const f = fixture(t);
  await f.pass();
  f.advance();
  assert.notEqual(await f.send(TREATMENT[0]!, MODEL), BASE);
  assert.ok(Buffer.from(await f.send(CONTROL[0]!, MODEL)).equals(Buffer.from(BASE)));
  assert.equal(f.events.at(-1)?.arm, "control");
});

test("W1-T14151 criterion 3: either losing guard rolls the lesson back at the cohort floor", async t => {
  for (const loss of ["green", "refused"] as const) {
    const f = fixture(t);
    await f.pass();
    f.advance();
    const floor = f.state().lessons[0]!.promotion.denominatorFloor;
    for (let i = 0; i < floor; i += 1) {
      await f.send(CONTROL[i]!, MODEL, loss === "green" ? "green" : "red");
      await f.send(TREATMENT[i]!, MODEL, loss === "green" ? "red" : "refused");
      if (i === floor - 2) {
        await f.pass();
        assert.equal(f.state().lessons[0]?.promotion.state, "canary");
      }
    }
    await f.pass();
    assert.equal(f.state().lessons[0]?.promotion.state, "rolled_back");
    assert.equal(await f.send(TREATMENT[0]!, MODEL), BASE);
  }
});

test("W1-T14151 criterion 4: registration precedes exposure and promotion reaches both task arms", async t => {
  const f = fixture(t);
  await f.pass();
  const initial = f.state().lessons[0]!;
  assert.match(initial.protocolHash, /^[a-f0-9]{64}$/);
  assert.equal(await f.send(TREATMENT[0]!, MODEL), BASE, "the registration timestamp must precede the assignment");
  f.advance();
  for (let i = 0; i < initial.promotion.denominatorFloor; i += 1) {
    await f.send(CONTROL[i]!, MODEL, "green");
    await f.send(TREATMENT[i]!, MODEL, "green");
  }
  await f.send(TREATMENT[0]!, MODEL, "refused"); // A repeat task contributes only its first settled outcome.
  const first = f.events.find(row => row.step === ASSIGNMENT)!;
  assert.ok(first.ts! > initial.promotion.createdAt);
  assert.equal(first.protocol_hash, initial.protocolHash);
  await f.pass();
  assert.equal(f.state().lessons[0]?.promotion.state, "observing");
  f.advance();
  await f.pass();
  assert.equal(f.state().lessons[0]?.promotion.state, "promoted");
  assert.match(await f.send(CONTROL[0]!, MODEL), /Keep existing test files/);
  assert.match(await f.send(TREATMENT[0]!, MODEL), /Keep existing test files/);
  assert.equal(await f.send(CONTROL[0]!, "gpt-6-luna"), BASE);
});
