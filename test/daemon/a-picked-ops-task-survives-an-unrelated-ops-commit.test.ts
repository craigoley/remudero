/**
 * W1-T17117 — A PICKED OPS TASK SURVIVES AN UNRELATED COMMIT TO EITHER MAIN.
 *
 * The last check before a build starts re-reads the ops catalog. It used to refuse the pick when either main had moved
 * since the selection began, though the picked record was untouched: 36 selections in 24 hours on the fleet. Now a moved
 * catalog refuses only a pick whose own record changed, went away or is held, and an unproven catalog still refuses all.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import "#src/lib/live-analytics-snapshot-cache.js";
import { fixedClock } from "#src/lib/clock.js";
import { createDaemonMemoryGovernor } from "#src/lib/daemon-memory-policy.js";
import { runDaemon, type DaemonDeps, type OpsTaskDispatchRead } from "#src/lib/daemon.js";
import { parseTasksFromYaml, type Plan } from "#src/lib/plan.js";

const HELD = "dispatch.ops_catalog_held";
const sha = (digit: string): string => digit.repeat(40);

/** A record shaped like a filed ops shard: the contract, its scope and its narrative. */
const record = (id: string, over: Record<string, string> = {}): string => {
  const fields: Record<string, string> = {
    title: `"fixture ${id}"`, repo: "remudero", depends_on: "[]", priority: "1", type: "implement", verify: "auto", risk: "medium",
    origin: '"operator-session#fixture"', files: `[src/lib/${id.toLowerCase()}.ts]`, status: "queued", attempts: "0",
    acceptance: `[{claim: "${id} works", proof: "unit test: ${id} criterion 1"}]`, design: `"build ${id}"`, ...over,
  };
  return `- id: ${id}\n${Object.entries(fields).map(([key, value]) => `  ${key}: ${value}\n`).join("")}`;
};
const planOf = (text: string): Plan => {
  const tasks = parseTasksFromYaml(text, "plan/tasks.yaml");
  return { tasks, byId: new Map(tasks.map(task => [task.id, task])) };
};
const selected = (opsText: string, over: { publicCommit?: string; opsCommit?: string; digest?: string } = {}): OpsTaskDispatchRead => ({
  outcome: "selected", publicCommit: over.publicCommit ?? sha("a"),
  source: { outcome: "ok", plan: planOf(opsText), opsCommit: over.opsCommit ?? sha("b"), identityDigest: (over.digest ?? "c").repeat(64) },
});
/** The catalog after a commit to the ops main: another commit, and the digest that binds it. */
const moved = (opsText: string): OpsTaskDispatchRead => selected(opsText, { opsCommit: sha("d"), digest: "e" });

const PUBLIC = record("PUB-1", { priority: "5" });
const PICK = record("OPS-1", { priority: "0" });
const OTHER = record("OPS-OTHER", { priority: "9", status: "blocked" });
const BEFORE = PICK + OTHER;
const UNRELATED = PICK + record("OPS-OTHER", { priority: "9", status: "blocked", design: '"edited by someone else"' }) +
  record("OPS-NEW", { priority: "9", status: "blocked" });

interface Run { ran: string[]; holds: unknown[]; admissions: number }

/** The first dispatch tick of a daemon whose catalog read answers `atAdmission` once the named selection has settled. Only
 *  that tick's starts and holds are reported: the next one reselects from the moved catalog and would hide a refused pick. */
async function firstTick(atAdmission: () => OpsTaskDispatchRead,
  { at = "tick", before = BEFORE, laneCount = 1, merged: done = [], publicText = PUBLIC }:
    { at?: "tick" | "lane-refill"; before?: string; laneCount?: number; merged?: string[]; publicText?: string } = {}): Promise<Run> {
  const merged = new Set<string>(done), ran: string[] = [], holds: unknown[] = [];
  let hasMoved = false, admissions = 0, ticks = 0;
  let release!: () => void;
  // A lane refills only while another is busy, so the public build runs until the refill has started or been refused.
  const refillSettled = new Promise<void>(resolve => { release = resolve; });
  const deps: DaemonDeps = {
    refreshMerged: () => id => merged.has(id), targetRepo: "remudero",
    runOne: async id => {
      if (ticks === 1) ran.push(id);
      if (at === "lane-refill" && id === "PUB-1") await refillSettled;
      if (id === "OPS-2") release();
      merged.add(id);
      return { taskId: id, runId: id, merged: true, costUsd: 0, verdict: "merged" };
    },
    checkPause: () => undefined, checkStop: () => ticks > 1 ? "fixture stop" : undefined, sleep: async () => {},
    now: fixedClock(Date.parse("2026-01-01T00:00:00Z")).date, bootCheckoutBlocked: "",
    memoryGovernor: createDaemonMemoryGovernor({ read: () => ({ rss_bytes: 1 }), heapUsed: () => 1, setFlags: () => {} }),
    heapStatistics: () => ({ used_heap_size: 1, heap_size_limit: 1_000_000_000 }),
    log: (step, data = {}) => {
      if (step === "daemon.tick") ticks++;
      if (step === "dispatch.selection_timing" && data.site === at) hasMoved = true;
      if (step === HELD && ticks === 1) holds.push(data.outcome);
      if (step === HELD || step === "dispatch.lane_refill_held") release();
    },
    readOpsTaskDispatch: () => {
      if (!hasMoved) return selected(before);
      admissions++;
      return atAdmission();
    },
  };
  await runDaemon(planOf(publicText), deps, { max: 3, laneCount });
  return { ran, holds, admissions };
}

test("W1-T17117 criterion 1: an ops task picked by a tick starts when the ops main moves before admission and its record is the same", async () => {
  const control = await firstTick(() => selected(BEFORE));
  assert.deepEqual(control.ran, ["OPS-1"], "control: the ops task is the tick's pick when nothing moves");
  const run = await firstTick(() => moved(UNRELATED));
  assert.ok(run.admissions > 0, "control: admission read the moved catalog");
  assert.deepEqual(run.ran, ["OPS-1"]);
  assert.deepEqual(run.holds, [], "nothing is held for another record's commit");
  // Another record that newly breaks the composition holds itself, never the pick.
  const broken = await firstTick(() => moved(PICK + record("PUB-1") + record("OPS-NEW", { depends_on: "[OPS-ABSENT]" })));
  assert.deepEqual(broken.ran, ["OPS-1"]);
  assert.deepEqual(broken.holds, []);
});

test("W1-T17117 criterion 2: a lane refill's pick starts too, and so does a pick after the public main moved", async () => {
  const second = record("OPS-2", { priority: "2" });
  const refill = await firstTick(() => moved(UNRELATED + second), 
    { at: "lane-refill", before: BEFORE + second, laneCount: 2, publicText: record("PUB-1", { priority: "1" }) });
  assert.ok(refill.admissions > 0, "control: the refill's admission read the moved catalog");
  assert.deepEqual(refill.ran, ["OPS-1", "PUB-1", "OPS-2"]);
  assert.deepEqual(refill.holds, []);

  const publicMoved = await firstTick(() => selected(BEFORE, { publicCommit: sha("f") }));
  assert.ok(publicMoved.admissions > 0);
  assert.deepEqual(publicMoved.ran, ["OPS-1"]);
  assert.deepEqual(publicMoved.holds, []);
});

test("W1-T17117 criterion 3: a pick whose own record changed, went away or is held is refused", async t => {
  const edited = (over: Record<string, string>): string => record("OPS-1", { priority: "0", ...over }) + OTHER;
  const cases: Record<string, string> = {
    status: edited({ status: "blocked" }), verify: edited({ verify: "human" }), priority: edited({ priority: "3" }),
    "a dependency": edited({ depends_on: "[OPS-OTHER]" }), files: edited({ files: "[src/lib/elsewhere.ts]" }),
    "a criterion": edited({ acceptance: '[{claim: "OPS-1 differs", proof: "unit test: OPS-1 criterion 1"}]' }),
    "the design alone": edited({ design: '"build it another way"' }), "a hold": edited({ dispatch_hold: "true" }),
    "the record gone": OTHER,
    "a dependency neither catalog holds": edited({ depends_on: "[OPS-ABSENT]" }),
  };
  for (const [name, text] of Object.entries(cases)) {
    await t.test(name, async () => {
      const run = await firstTick(() => moved(text));
      assert.ok(run.admissions > 0, "control: admission read the moved catalog");
      assert.deepEqual(run.ran, []);
      assert.deepEqual(run.holds, ["selection_changed"]);
    });
  }
  // Held by the newer composition though its own bytes are the same: its prerequisite lost a valid edge.
  await t.test("a prerequisite the newer composition holds", async () => {
    const child = record("OPS-1", { priority: "0", depends_on: "[OPS-OTHER]" });
    const done = { before: child + record("OPS-OTHER", { priority: "9" }) };
    const ready = await firstTick(() => selected(done.before), { ...done, merged: ["OPS-OTHER"] });
    assert.deepEqual(ready.ran, ["OPS-1"], "control: with its prerequisite merged, the same pick starts");
    const run = await firstTick(() => moved(child + record("OPS-OTHER", { priority: "9", depends_on: "[OPS-ABSENT]" })), { ...done, merged: ["OPS-OTHER"] });
    assert.deepEqual(run.ran, []);
    assert.deepEqual(run.holds, ["selection_changed"]);
  });
});

test("W1-T17117 criterion 4: an unproven catalog at admission refuses the ops pick and leaves the public one alone", async t => {
  const ok = moved(UNRELATED) as Extract<OpsTaskDispatchRead, { outcome: "selected" }>;
  const broken = planOf(BEFORE);
  const cases: Record<string, OpsTaskDispatchRead> = {
    "turned off": { outcome: "off" },
    "another repository": { outcome: "unavailable", reason: "selection_changed" },
    "unreadable selection": { outcome: "unavailable", reason: "selection_unreadable" },
    "unreadable source": { ...ok, source: { outcome: "unreadable" } },
    "stale source": { ...ok, source: { outcome: "stale" } },
    "no plan": { ...ok, source: { ...ok.source, plan: undefined } },
    "no digest": { ...ok, source: { ...ok.source, identityDigest: undefined } },
    "a bad ops commit": { ...ok, source: { ...ok.source, opsCommit: "main" } },
    "a bad public commit": { ...ok, publicCommit: "main" },
    "a malformed plan": { ...ok, source: { ...ok.source, plan: { tasks: [...broken.tasks, broken.tasks[0]!], byId: broken.byId } } },
  };
  for (const [name, answer] of Object.entries(cases)) {
    await t.test(name, async () => {
      const run = await firstTick(() => answer, { laneCount: 2 });
      assert.ok(run.admissions > 0, "control: admission read the catalog");
      assert.deepEqual(run.ran, ["PUB-1"]);
      assert.equal(run.holds.length, 1, JSON.stringify(run.holds));
    });
  }
});
