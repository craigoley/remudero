import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Clock } from "#src/lib/clock.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { parseTasksFromYaml, type Task } from "#src/lib/plan.js";
import { buildQueueJudgeSources, queueJudgeInventory } from "#src/lib/queue-judge-gardener.js";

// W1-T18775: a pass took 49 minutes on 2026-12-24, because each of over a thousand queued tasks scanned every evidence row.

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const HOUR = 3_600_000;
const at = (hoursAgo: number): string => new Date(NOW - hoursAgo * HOUR).toISOString();
type Row = Record<string, unknown>;

const id = (n: number): string => `W1-T${1000 + n}`;
/** Task n waits on task n - 1, except each tenth, which starts a chain of its own. */
const shard = (n: number): string => [
  `- id: ${id(n)}`, `  title: "task ${n}"`, "  repo: remudero", `  depends_on: [${n % 10 === 0 ? "" : id(n - 1)}]`, "  type: implement", "  verify: auto",
  "  risk: low", "  files:", `    - src/${n}.ts`, `  priority: ${n + 1}`, "  status: queued", "  attempts: 0", "",
].join("\n");

const LEDGER: Row[] = [
  { step: "run.start", task_id: id(1), run_id: "a", ts: at(9) },
  { step: "run.start", task_id: id(1), run_id: "b", ts: at(5) },
  { step: "verdict", task_id: id(1), verdict: "FAIL", ts: at(8) },
  { step: "verdict", task_id: id(1), verdict: "STOPPED", ts: at(4) },
  { step: "sweep.disposed", task_id: id(2), pr_number: 7, disposition: "stuck-red", reason: "red", ts: at(6) },
  { step: "sweep.disposed", task_id: id(2), pr_number: 7, disposition: "waiting", reason: `behind ${id(3)}`, ts: at(2) },
  { step: "sweep.disposed", task_id: id(4), pr_number: 8, disposition: "waiting", reason: "closed since", ts: at(1) },
  { step: "dispatch.cost_of_delay.ready", task_id: "DAEMON", unscored: [id(5)], ts: at(7) },
  { step: "dispatch.cost_of_delay.ready", task_id: "DAEMON", unscored: [id(6)], ts: at(3) },
  { step: "run.start", task_id: "W1-T1", run_id: "c", ts: at(3) },
];

/** One inventory over `tasks` queued tasks: the prompt it asks, and how often it read a ledger row's step. */
async function pass(t: { after: (fn: () => void) => void }, tasks: number): Promise<{ prompt: string; stepReads: number }> {
  const root = mkdtempSync(join(tmpdir(), "rmd-queue-judge-index-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"), { recursive: true });
  const shards = new Map<string, string>(), texts = new Map<string, string>(), all: Task[] = [];
  for (let n = 0; n < tasks; n += 1) {
    const rel = `plan/tasks.d/${id(n)}.yaml`;
    shards.set(id(n), rel);
    texts.set(rel, shard(n));
    all.push(...parseTasksFromYaml(shard(n), rel));
  }
  let stepReads = 0, prompt = "";
  const counted = LEDGER.map((row) => new Proxy(row, { get: (target, key) => { if (key === "step") stepReads += 1; return target[key as string]; } }));
  const clock: Clock = { now: () => NOW, date: () => new Date(NOW), iso: () => new Date(NOW).toISOString() };
  const deps: GardenerDeps = {
    stateDir: join(root, "state"), repoRoot: root, clock, seed: 1, log: () => {}, escalate: () => "https://example.test/issues/1",
    openWorkspace: () => { throw new Error("no checkout is opened by an inventory"); },
  };
  const sources = buildQueueJudgeSources(deps, {
    clock, plan: () => ({ open: all, all, shards }), readShard: (rel) => texts.get(rel)!,
    ledger: (steps) => counted.filter((row) => steps.includes(String(row.step))),
    incidents: () => [], openPrNumbers: () => new Set([7]), filingDates: () => new Map(), history: () => [], churn: () => 99, credited: () => 0,
    promptWindow: () => ({ tokens: 1_000_000, model: "test-model" }),
    judgeText: async (text: string) => { prompt = text; return '{"moves":[]}'; },
  });
  await queueJudgeInventory(sources, deps);
  return { prompt, stepReads };
}

test("W1-T18775 criterion 1: a queue ten times as long reads the evidence rows no more often", async (t) => {
  const few = await pass(t, 10), many = await pass(t, 100);
  assert.ok(few.stepReads >= LEDGER.length, "the control: the pass read every row");
  assert.equal((many.prompt.match(/^\{"id":"W1-T/gm) ?? []).length, 100, "every queued task was put to the judge");
  assert.equal(many.stepReads, few.stepReads);
});

test("W1-T18775 criterion 2: each task's evidence still names its own runs, verdict, pull requests and dependents", async (t) => {
  const { prompt } = await pass(t, 10);
  const facts = new Map([...prompt.matchAll(/^\{"id":"(W1-T\d+)".*$/gm)].map((line) => [line[1]!, line[0]]));
  const has = (n: number, text: string): void => assert.ok(facts.get(id(n))!.includes(text), `${id(n)} names "${text}": ${facts.get(id(n))}`);
  has(1, "2 run.start row(s)");
  has(1, "last verdict=STOPPED");
  has(8, `1 open dependent(s): ${id(9)} (direct: ${id(9)})`);
  has(7, `2 open dependent(s): ${id(8)}, ${id(9)} (direct: ${id(8)})`);
  has(2, "#7");
  has(3, "#7");
  has(6, "unscored by the dispatch cost-of-delay context");
  assert.doesNotMatch(facts.get(id(5))!, /unscored/, "only the newest reading counts");
  assert.doesNotMatch(facts.get(id(4))!, /#8/, "a pull request that is no longer open is left out");
  assert.doesNotMatch(facts.get(id(5))!, /run\.start row/, "a task that never ran has no attempts");
});
