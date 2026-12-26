import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";

import { applyBacklogActions, backlogGardenSpec, backlogInventory, type BacklogSources } from "#src/lib/backlog-gardener.js";
import { fixedClock } from "#src/lib/clock.js";
import { runGardenAsync } from "#src/lib/gardener.js";
import { REGISTERED_GARDEN_NAMES, gardenSchedule } from "#src/lib/garden-registry.js";
import type { MainCommit } from "#src/lib/hot-file-gardener.js";
import type { PlanInventory } from "#src/lib/plan-gardener.js";
import type { Task } from "#src/lib/plan.js";
import { GARDEN_BRANCH_RE } from "#src/run-task.js";

const NOW = new Date("2026-10-01T12:00:00.000Z");
function task(id: string, fields: Partial<Task> = {}): Task {
  return { id, title: `task ${id}`, repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "low", status: "queued", attempts: 0, files: [`src/${id}.ts`], ...fields };
}
function fixture(t: { after: (fn: () => void) => void }, tasks: Task[], opts: { rows?: Record<string, unknown>[]; history?: MainCommit[]; merges?: number; proofs?: string[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "rmd-backlog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  const shards = new Map<string, string>();
  for (const item of tasks) {
    const rel = `plan/tasks.d/${item.id}.yaml`;
    shards.set(item.id, rel);
    writeFileSync(join(root, rel), `- id: ${item.id}\n  title: ${item.title}\n${item.priority === undefined ? "" : `  priority: ${item.priority}\n`}  status: queued\n`);
  }
  const plan: PlanInventory = { open: tasks, all: tasks, shards };
  const sources: BacklogSources = {
    repoRoot: root,
    openDecisions: async () => [],
    plan: () => plan,
    ledger: () => opts.rows ?? [],
    history: () => opts.history ?? [],
    mergedLastDay: () => opts.merges ?? 2,
    clock: fixedClock(NOW.getTime()),
    fileExists: () => true,
    proofsHolding: () => new Set(opts.proofs ?? []),
  };
  return { root, shards, sources, stateDir: join(root, "state"), read: (id: string) => readFileSync(join(root, shards.get(id)!), "utf8") };
}

test("W1-T4941: an unprioritized task still valid is proposed a priority with its reason", (t) => {
  const parent = task("W1-T1");
  const dependent = task("W1-T2", { depends_on: [parent.id], priority: 1 });
  const f = fixture(t, [parent, dependent]);
  const inv = backlogInventory(f.sources);
  assert.equal(inv.candidates.length, 1);
  assert.deepEqual(inv.candidates[0]?.disposition, { kind: "band", band: 2 });
  assert.match(inv.candidates[0]!.reason, /Unblocks 1 open dependent/);
  assert.deepEqual(applyBacklogActions(f.root, f.shards, inv.candidates), [f.shards.get(parent.id)]);
  assert.match(f.read(parent.id), /priority: 2/);
  assert.match(f.read(parent.id), /backlog gardener: band=2 evidence=/);
});

/** A proof the merged commit made true: the gardener withdraws only a task whose own proofs hold on main. */
const SHIPPED = [{ claim: "the merged change ships it", proof: "grep: shipped in src/a.ts" }];
function ship(root: string): void {
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const shipped = true;\n");
}

test("W1-T4941: an overtaken task is proposed for retirement with cited evidence", (t) => {
  const item = task("W1-T3", { files: ["src/a.ts", "src/b.ts"], acceptance: SHIPPED });
  const sha = "a".repeat(40);
  const f = fixture(t, [item], { history: [{ sha, at: NOW.toISOString(), subject: "fix(core): done (#123)", files: ["src/a.ts", "src/b.ts"] }] });
  ship(f.root);
  const inv = backlogInventory(f.sources);
  assert.deepEqual(inv.candidates[0]?.disposition, { kind: "retire", retirement: "withdrawn" });
  assert.match(inv.candidates[0]!.reason, new RegExp(sha));
  applyBacklogActions(f.root, f.shards, inv.candidates);
  assert.match(f.read(item.id), /retirement: withdrawn/);
});

test("W1-T4941: a retirement proposal proves its new decision on the shard", async (t) => {
  const item = task("W1-T13", { files: ["src/a.ts", "src/b.ts"], acceptance: SHIPPED });
  const f = fixture(t, [item], { history: [{ sha: "a".repeat(40), at: NOW.toISOString(), subject: "fix(core): done (#123)", files: ["src/a.ts", "src/b.ts"] }] });
  ship(f.root);
  let body = "";
  const deps = {
    stateDir: f.stateDir, repoRoot: f.root, log: () => {}, seed: 1,
    openWorkspace: () => ({ root: f.root, land: (p: { body: string }) => { body = p.body; return "https://example.test/pull/1"; }, dispose: () => {} }),
  };
  const action = backlogInventory(f.sources).candidates[0]!;
  await runGardenAsync(backlogGardenSpec(deps, f.sources), deps);
  assert.match(body, new RegExp(`proof: grep: \\^  retirement: ${(action.disposition as { retirement: string }).retirement}\\$ in plan/tasks.d/W1-T13\\.yaml`));
  assert.match(f.read(item.id), /retirement: withdrawn/);
});

test("W1-T4941: a bounded pass writes exact decision proofs in one plan-only PR", async (t) => {
  const items = [task("W1-T12"), task("W1-T2"), task("W1-T7")];
  const f = fixture(t, items, { merges: 2 });
  const inv = backlogInventory(f.sources);
  assert.equal(inv.examined, 2);
  assert.deepEqual(inv.candidates.map((a) => a.target), ["W1-T2", "W1-T7"]);
  const landed: Array<{ paths: string[]; body: string }> = [];
  const deps = {
    stateDir: f.stateDir, repoRoot: f.root, log: () => {}, seed: 1,
    openWorkspace: () => ({ root: f.root, land: (p: { paths: string[]; title: string; body: string }) => { landed.push(p); return "https://example.test/pull/1"; }, dispose: () => {} }),
  };
  const result = await runGardenAsync(backlogGardenSpec(deps, f.sources), deps);
  assert.equal(result.prUrl, "https://example.test/pull/1");
  assert.equal(landed.length, 1);
  assert.deepEqual(landed[0]?.paths, [f.shards.get("W1-T2"), f.shards.get("W1-T7")]);
  assert.match(landed[0]!.body, /Evidence: fanout=/);
  for (const action of inv.candidates) {
    assert.match(landed[0]!.body, new RegExp(`proof: grep: \\^  priority: ${(action.disposition as { band: number }).band}\\$ in plan/tasks.d/${action.target}\\.yaml`));
  }
  assert.doesNotMatch(landed[0]!.body, /proof: grep: backlog gardener: in /, "the marker alone already exists on a banded task's base");
  assert.doesNotMatch(f.read("W1-T12"), /backlog gardener/);
});

test("W1-T4941: an operator-set priority is never changed", (t) => {
  const operator = task("W1-T4", { priority: 1 });
  const f = fixture(t, [operator, task("W1-T5")]);
  const inv = backlogInventory(f.sources);
  assert.deepEqual(inv.candidates.map((a) => a.target), ["W1-T5"]);
  applyBacklogActions(f.root, f.shards, inv.candidates);
  assert.match(f.read(operator.id), /priority: 1/);
  assert.doesNotMatch(f.read(operator.id), /backlog gardener/);
});

test("W1-T4941: a quiet day cannot retire an unproven task", (t) => {
  const item = task("W1-T6", { rationale: "Observed dispatch.value.refused in the ledger." });
  const f = fixture(t, [item], { rows: [{ step: "dispatch.value.refused", ts: "2026-09-29T12:00:00.000Z" }] });
  const inv = backlogInventory(f.sources);
  assert.deepEqual(inv.candidates[0]?.disposition, { kind: "band", band: 4 });
  assert.match(inv.candidates[0]!.reason, /task remains valid/);
  // W1-T17208: the cited symptom is read over the two days judgeBacklog compares; the row sits in the previous day.
  assert.deepEqual(inv.candidates[0]!.evidence.symptoms[0], { step: "dispatch.value.refused", recent: 0, previousDay: 1 });
});

test("backlog stale actions preserve explicit operator priorities at the write boundary", async (t) => {
  for (const priority of ["priority: 2.5", "priority: 2", "priority: 2 # operator", "priority:  2", "priority: 2e0", "priority: '2'", "\"priority\": 2", "priority : 2", "priority:"]) {
    for (const retirement of [false, true]) {
      await t.test(`${priority}; ${retirement ? "retire" : "place"}`, (t) => {
        const item = task("W1-T14");
        const f = fixture(t, [item], { proofs: retirement ? [item.id] : [] });
        const actions = backlogInventory(f.sources).candidates;
        assert.equal(actions.length, 1, "positive control: a real action predates the amendment");
        assert.equal(actions[0]!.disposition.kind, retirement ? "retire" : "band");
        const amended = f.read(item.id).replace("  status:", `  ${priority}\n  status:`) + "  # risk-ruling pin: operator-owned\n";
        parseYaml(amended, { uniqueKeys: true });
        writeFileSync(join(f.root, f.shards.get(item.id)!), amended);
        assert.deepEqual(applyBacklogActions(f.root, f.shards, actions), []);
        assert.equal(f.read(item.id), amended, "the priority, status and risk pin remain byte-identical");
        parseYaml(f.read(item.id), { uniqueKeys: true });
      });
    }
  }
});

test("backlog stale actions preserve an operator amendment of a gardener-owned band", (t) => {
  for (const priority of ["2.5", "1", "4 # operator reaffirmed", "4e0"]) {
    const item = task("W1-T15");
    const f = fixture(t, [item]);
    const actions = backlogInventory(f.sources).candidates;
    assert.deepEqual(applyBacklogActions(f.root, f.shards, actions), [f.shards.get(item.id)]);
    const amended = f.read(item.id).replace("priority: 4", `priority: ${priority}`);
    parseYaml(amended, { uniqueKeys: true });
    writeFileSync(join(f.root, f.shards.get(item.id)!), amended);
    assert.deepEqual(applyBacklogActions(f.root, f.shards, actions), []);
    assert.equal(f.read(item.id), amended, "an old marker cannot authorize rewriting another priority representation");
  }
});

test("backlog stale actions refuse a shard with duplicate priority keys", (t) => {
  const item = task("W1-T16");
  const f = fixture(t, [item]);
  const actions = backlogInventory(f.sources).candidates;
  applyBacklogActions(f.root, f.shards, actions);
  item.priority = 4;
  f.sources.proofsHolding = () => new Set([item.id]);
  const retirement = backlogInventory(f.sources).candidates;
  assert.equal(retirement[0]!.disposition.kind, "retire", "positive control: retirement would change the owned band");
  const broken = f.read(item.id).replace("  status:", "  priority: 2.5\n  status:");
  writeFileSync(join(f.root, f.shards.get(item.id)!), broken);
  assert.deepEqual(applyBacklogActions(f.root, f.shards, retirement), []);
  assert.equal(f.read(item.id), broken, "invalid current evidence is not rewritten as a placement or retirement");
});

test("backlog priority guard preserves current proof-backed retirement of a canonical declared priority", (t) => {
  for (const priority of [1, 2.5]) {
    const item = task("W1-T17", { priority });
    const f = fixture(t, [item]);
    f.sources.satisfiedByMain = () => new Map([[item.id, { branch: "run-W1-T17-fixture", headSha: "a".repeat(40), files: ["test/fixture.test.ts"] }]]);
    const actions = backlogInventory(f.sources).candidates;
    assert.equal(actions.length, 1);
    assert.equal(actions[0]!.disposition.kind, "retire");
    assert.deepEqual(applyBacklogActions(f.root, f.shards, actions), [f.shards.get(item.id)]);
    assert.match(f.read(item.id), /retirement: closed/);
    assert.equal(parseYaml(f.read(item.id), { uniqueKeys: true })[0].priority, undefined);
  }
});

test("W1-T4941: an absent symptom without a historical hit stays queued", (t) => {
  const item = task("W1-T9", { rationale: "Observed dispatch.value.refused." });
  const f = fixture(t, [item]);
  assert.deepEqual(backlogInventory(f.sources).candidates[0]?.disposition, { kind: "band", band: 4 });
});

test("W1-T4941: unreadable symbol evidence stops the proposal", (t) => {
  const item = task("W1-T11", { rationale: "Needs `liveSymbol`", files: ["src/missing.ts"] });
  const f = fixture(t, [item]);
  assert.throws(() => backlogInventory(f.sources), /cannot read src\/missing\.ts for symbol evidence/);
});

test("W1-T4941: proofs that became true on main justify a closed retirement", (t) => {
  const item = task("W1-T10");
  const f = fixture(t, [item], { proofs: [item.id] });
  const action = backlogInventory(f.sources).candidates[0]!;
  assert.deepEqual(action.disposition, { kind: "retire", retirement: "closed" });
  assert.match(action.reason, /Acceptance proofs now hold/);
});

test("W1-T4941: rolling evidence does not re-propose the same band, but a changed band is proposed", (t) => {
  const item = task("W1-T8", { rationale: "Observed dispatch.value.refused." });
  let rows: Record<string, unknown>[] = [{ step: "dispatch.value.refused", ts: "2026-10-01T11:00:00.000Z" }];
  const f = fixture(t, [item]);
  f.sources.ledger = () => rows;
  const first = backlogInventory(f.sources);
  applyBacklogActions(f.root, f.shards, first.candidates);
  item.priority = 2;
  assert.deepEqual(backlogInventory(f.sources).candidates, []);
  rows = [...rows, { step: "dispatch.value.refused", ts: "2026-10-01T11:30:00.000Z" }];
  assert.deepEqual(backlogInventory(f.sources).candidates, [], "a second hit leaves the placement at band 2");
  rows = [
    { step: "dispatch.value.refused", ts: "2026-09-30T11:00:00.000Z" },
    { step: "dispatch.value.refused", ts: "2026-10-01T11:30:00.000Z" },
  ];
  const changed = backlogInventory(f.sources).candidates;
  assert.deepEqual(changed[0]?.disposition, { kind: "band", band: 3 });
  applyBacklogActions(f.root, f.shards, changed);
  assert.match(f.read(item.id), /status: queued\n  # backlog gardener: band=3 evidence=[a-f0-9]{16}\n/);
  assert.doesNotMatch(f.read(item.id), /evidence=[a-f0-9]{16}\n\n/, "replacing the old marker must not add blank lines");
  item.priority = 1;
  assert.deepEqual(backlogInventory(f.sources).candidates, [], "an operator amendment takes ownership");
});

test("W1-T4941: the default ledger reader sees live symptoms and refuses an incomplete archive", (t) => {
  const item = task("W1-T9", { rationale: "Observed dispatch.value.refused." });
  const f = fixture(t, [item]);
  writeFileSync(join(f.stateDir, "ledger.ndjson"), JSON.stringify({ step: "dispatch.value.refused", ts: "2026-10-01T11:00:00.000Z" }) + "\n");
  const deps = {
    stateDir: f.stateDir, repoRoot: f.root, log: () => {},
    openWorkspace: () => ({ root: f.root, land: () => undefined, dispose: () => {} }),
  };
  const { ledger: _fixtureLedger, ...overrides } = f.sources;
  const spec = backlogGardenSpec(deps, overrides);
  assert.equal(spec.inventory().candidates[0]?.evidence.symptoms[0]?.recent, 1, "the default reads the live ledger row");

  writeFileSync(join(f.stateDir, "ledger.2026-09-30T00-00-00-000Z.ndjson.gz"), "not a gzip archive");
  assert.throws(() => spec.inventory(), /backlog gardener: incomplete ledger union/, "a partial corpus cannot price a backlog decision");
});

test("W1-T4941: the backlog gardener uses the off-loop garden registry and a conforming branch", () => {
  assert.ok(REGISTERED_GARDEN_NAMES.includes("backlog"));
  assert.equal(gardenSchedule("backlog").intervalFor(60_000), 60_000);
  assert.equal(GARDEN_BRANCH_RE.test("backlog-garden-1790857990012"), true);
});
