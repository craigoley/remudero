import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { buildQueueJudgeSources, queueJudgeInventory, readQueueJudgeAnswer } from "#src/lib/queue-judge-gardener.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Move = Record<string, unknown> & { expected_outcome: Record<string, unknown> };
const IDS = ["W1-T1", "W1-T2", "W1-T3"];
const good = (id: string): Move => ({
  id, priority: 1, reason: "another attempt is waiting", evidence: ["attempts"], expected_cost_of_delay: 2,
  expected_outcome: { unblocks_tasks: [], ends_incidents: [], unsticks_prs: [], starts_within: 2 },
});
/** What the fleet's judge sent on 2026-12-31: the three listed outcome arrays, and no start window. */
const noWindow = (id: string): Move => ({ ...good(id), expected_outcome: { unblocks_tasks: [], ends_incidents: [], unsticks_prs: [] } });
const textIncidents = (id: string): Move => ({ ...good(id), expected_outcome: { ...good(id).expected_outcome, ends_incidents: "none" } });
const textCost = (id: string): Move => ({ ...good(id), expected_cost_of_delay: "high" });

function world(t: TestContext, answers: readonly Move[][]) {
  const { dir } = ownedFixtureDir(t, "queue-judge-any-malformed");
  const texts = new Map(IDS.map((id) => [id, [
    `- id: ${id}`, "  title: queue judge retry", "  repo: remudero", "  depends_on: []",
    "  type: implement", "  verify: auto", "  risk: low", "  priority: 2", "  status: queued", "  attempts: 1",
  ].join("\n")]));
  const tasks = [...texts].flatMap(([id, text]) => parseTasksFromYaml(text, id));
  const rows: Array<Record<string, unknown> & { step: string }> = [], prompts: string[] = [];
  const deps: GardenerDeps = {
    stateDir: dir, repoRoot: dir, clock: fixedClock(Date.parse("2026-12-31T20:00:00Z")),
    log: (step, extra) => void rows.push({ step, ...extra }),
    openWorkspace: () => { throw new Error("inventory does not open a workspace"); },
  };
  const sources = buildQueueJudgeSources(deps, {
    plan: () => ({ all: tasks, open: tasks, shards: new Map(IDS.map((id) => [id, id])) }),
    readShard: (path) => texts.get(path)!, openPrNumbers: () => new Set(), incidents: () => [],
    history: () => [], filingDates: () => new Map(), churn: () => 1, credited: () => 0,
    judgeText: async (prompt) => {
      prompts.push(prompt);
      return JSON.stringify({ moves: answers[prompts.length - 1] ?? assert.fail("the judge was asked too often") });
    },
  });
  const refused = () => rows.filter((r) => r.step === "queue_judge.row_refused").map((r) => [r.task_id, r.reason, r.got]);
  return { run: () => queueJudgeInventory(sources, deps), prompts, rows, refused };
}
const lastTaskLine = (lines: readonly string[]): number => lines.map((l) => l.startsWith('{"id":')).lastIndexOf(true);

test("W1-T20449: the queue judge reads the whole shape of an answer after the last task", async (t) => {
  const w = world(t, [IDS.map(good)]);
  const inventory = await w.run();
  assert.equal(inventory.moves.length + inventory.deferred.length, 3);
  assert.equal(w.prompts.length, 1, "a well-formed answer is asked for once");
  const lines = w.prompts[0]!.split("\n");
  const closing = lines.slice(lastTaskLine(lines) + 1).join("\n");
  const move = good("W1-T1");
  for (const key of [...Object.keys(move), ...Object.keys(move.expected_outcome)]) assert.ok(closing.includes(`"${key}":`), `${key} is named after the tasks`);
  assert.doesNotMatch(closing, /"starts_within":\s*\d/, "no sample value a judge could copy as its estimate");
});

test("W1-T20449: an answer whose every move is malformed is asked for again once, whichever fields were wrong", async (t) => {
  const w = world(t, [[noWindow("W1-T1"), textIncidents("W1-T2"), textCost("W1-T3")], IDS.map(good)]);
  const inventory = await w.run();
  assert.deepEqual([...inventory.moves, ...inventory.deferred].map((m) => m.target).sort(), IDS);
  assert.equal(w.prompts.length, 2);
  const [first, second] = w.prompts as [string, string];
  const retry = second.split("\n").filter((line) => line.startsWith("Retry: "));
  assert.deepEqual(retry, ["Retry: expected_outcome.starts_within, expected_outcome.ends_incidents, expected_cost_of_delay did not have that shape."]);
  assert.deepEqual(second.split("\n").filter((line) => line.startsWith('{"id":')), first.split("\n").filter((line) => line.startsWith('{"id":')), "the same evidence");
  assert.ok(second.length <= first.length, "a retry stays within the prompt bound");
});

test("W1-T20449: a retry that names every field is no longer than the prompt it repeats", async (t) => {
  const outcome = (key: string): Move => ({ ...good("W1-T1"), expected_outcome: { ...good("W1-T1").expected_outcome, [key]: "bad" } });
  const every = [
    null as unknown as Move, { ...good("W1-T1"), id: 7 }, { ...good("W1-T1"), priority: "1" }, { ...good("W1-T1"), reason: "" }, { ...good("W1-T1"), evidence: "attempts" },
    textCost("W1-T1"), { ...good("W1-T1"), expected_outcome: undefined as unknown as Record<string, unknown> },
    ...["unblocks_tasks", "ends_incidents", "unsticks_prs", "starts_within"].map(outcome),
  ];
  assert.equal(new Set(readQueueJudgeAnswer(JSON.stringify({ moves: every })).malformedRows.map((r) => r.field)).size, 11, "control: every field a row can fail on");
  const w = world(t, [every, IDS.map(good)]);
  await w.run();
  assert.ok(w.prompts[1]!.length <= w.prompts[0]!.length);
});

test("W1-T20449: a refused malformed move records what the judge sent in place of the field, never its text", async (t) => {
  const zero = { ...good("W1-T3"), expected_outcome: { ...good("W1-T3").expected_outcome, starts_within: 0 } };
  const w = world(t, [[noWindow("W1-T1"), textIncidents("W1-T2"), zero], IDS.map(good)]);
  await w.run();
  assert.deepEqual(w.refused(), [
    ["W1-T1", "malformed row 0: expected_outcome.starts_within", "missing"],
    ["W1-T2", "malformed row 1: expected_outcome.ends_incidents", "string"],
    ["W1-T3", "malformed row 2: expected_outcome.starts_within", "number"],
  ]);
});

test("W1-T20449: a judge that is malformed twice still ranks nothing, says so, and is not asked a third time", async (t) => {
  const w = world(t, [IDS.map(noWindow), IDS.map(noWindow)]);
  await assert.rejects(w.run, /every proposed row was refused/);
  assert.equal(w.prompts.length, 2);
  assert.equal(w.rows.filter((r) => r.step === "queue_judge.unavailable").length, 1);
});

test("W1-T20449: one good move stands beside malformed ones without another call", async (t) => {
  const w = world(t, [[good("W1-T1"), noWindow("W1-T2")]]);
  const inventory = await w.run();
  assert.deepEqual([...inventory.moves, ...inventory.deferred].map((m) => m.target), ["W1-T1"]);
  assert.equal(w.prompts.length, 1);
});
