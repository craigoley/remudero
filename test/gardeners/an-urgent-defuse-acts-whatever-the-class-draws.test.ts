/**
 * W1-T15073: an urgent defuse acts whatever the class draws.
 *
 * OBSERVED 2026-11-27: the expiring-fixture census reported 55 crossings inside its 7-day margin, yet
 * the gate gardener's passes acted only on the class that won the Beta draw ("compress"), so the
 * defuse class filed nothing while two suites went red under a shifted clock. A fixture deadline is a
 * date, not a sampled preference: a defuse whose crossing is inside the margin preempts the draw.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { GATE_GARDEN_CLASSES, gateGardenSpec, loadGateProbes, type GateGardenAction } from "#src/lib/gate-gardener.js";
import { gardenStatePath, planGarden, runGarden, type GardenCheckout, type GardenerDeps, type GardenState } from "#src/lib/gardener.js";
import { seededRandom } from "#src/lib/knowledge-value.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type C = (typeof GATE_GARDEN_CLASSES)[number];

/** Compress always draws near 1; every other class, defuse included, draws near 0 (below even odds). */
function drawsFavourCompress(): GardenState<C> {
  const classes = Object.fromEntries(GATE_GARDEN_CLASSES.map((c) => [c, c === "compress" ? { alpha: 1000, beta: 1 } : { alpha: 1, beta: 1000 }]));
  return { classes } as GardenState<C>;
}

function defuse(file: string, urgent: boolean, daysLeft = urgent ? 3 : 15): GateGardenAction {
  return {
    class: "defuse", target: file, reason: `a fixture in ${file} crosses its deadline`, file,
    edit: { kind: "defuse", finding: { file, line: 1, daysLeft } as never, leadDays: 21, urgent },
  };
}

function compress(file: string): GateGardenAction {
  return { class: "compress", target: file, reason: `compress ${file}`, file, edit: { kind: "compress", finding: { file } as never } };
}

async function gateFixture(t: { after: (fn: () => void) => void }) {
  const repo = gitRepo({ kind: "t15073-gate" });
  t.after(() => repo.cleanup());
  const stateDir = join(repo.dir, "state");
  mkdirSync(stateDir, { recursive: true });
  const workspace: GardenCheckout = { root: repo.dir, branch: "run-unfiled-1795800000000", land: () => "https://github.com/acme/remudero/pull/1", dispose: () => {} };
  const logs: { step: string; data: Record<string, unknown> }[] = [];
  const deps: GardenerDeps = {
    repoRoot: repo.dir, stateDir, clock: fixedClock(Date.parse("2026-11-28T12:00:00Z")), seed: 7,
    log: (step, data) => void logs.push({ step, data: (data ?? {}) as Record<string, unknown> }), openWorkspace: () => workspace,
  };
  const spec = gateGardenSpec(deps, await loadGateProbes(REPO_ROOT), { openOrigins: () => [], admissionViolations: () => [] });
  return { stateDir, deps, spec, logs };
}

test("W1-T15073 criterion 1: an urgent defuse candidate acts on the gate gardener's pass while a higher-drawn class has candidates", async (t) => {
  const f = await gateFixture(t);
  writeFileSync(gardenStatePath(f.stateDir, "gate"), JSON.stringify(drawsFavourCompress()) + "\n");
  const actions = [compress("src/lib/a.ts"), defuse("test/a.test.ts", true), defuse("test/b.test.ts", false)];
  let applied: GateGardenAction[] = [];
  // The real spec decides the class; only the inventory and the tree write are stood in for.
  const pass = {
    ...f.spec,
    inventoryAsync: undefined,
    cheapFingerprint: () => "t15073",
    inventory: () => ({ candidates: actions, tally: { trials: 0, successes: 0 } }),
    landingRefusal: undefined,
    prepare: () => [],
    apply: (_ws: GardenCheckout, plan: { actions: GateGardenAction[] }) => { applied = plan.actions; return undefined; },
  };
  runGarden(pass, f.deps);
  const scorecard = f.logs.find((l) => l.step === "gate.scorecard");
  assert.ok(scorecard, "the pass wrote its scorecard");
  assert.deepEqual(scorecard.data.acting, ["defuse"], "the urgent defuse's class acts, not the higher-drawn compress");
  assert.deepEqual(applied.map((a) => a.target).sort(), ["test/a.test.ts", "test/b.test.ts"], "the defuse class acts on its candidates");
});

test("W1-T15073 criterion 2: invariant:draws-decide-without-urgency — with no urgent defuse the chosen class is exactly the draw's choice", async (t) => {
  const f = await gateFixture(t);
  // A guard: it holds on origin/main (no preempt) and with this task's preempt alike.
  const preempt = f.spec.preempt;
  const states: GardenState<C>[] = [
    drawsFavourCompress(),
    { classes: Object.fromEntries(GATE_GARDEN_CLASSES.map((c) => [c, { alpha: 3, beta: 1 }])) } as GardenState<C>,
  ];
  const sets: GateGardenAction[][] = [
    [compress("src/lib/a.ts"), defuse("test/b.test.ts", false)],
    [compress("src/lib/a.ts")],
    [defuse("test/b.test.ts", false), defuse("test/c.test.ts", false)],
  ];
  for (const state of states) {
    for (const candidates of sets) {
      for (let seed = 1; seed <= 40; seed++) {
        const plain = planGarden({ classes: GATE_GARDEN_CLASSES, state, rng: seededRandom(seed), candidates: () => candidates });
        const withPreempt = planGarden({ classes: GATE_GARDEN_CLASSES, state, rng: seededRandom(seed), candidates: () => candidates, preempt, offered: () => [] });
        assert.deepEqual(withPreempt, plain, `seed ${seed}: no urgent candidate, so the draw alone decides`);
      }
    }
  }
  // A defuse outside the margin still competes on its draw: it loses to compress here.
  const lost = planGarden({ classes: GATE_GARDEN_CLASSES, state: drawsFavourCompress(), rng: seededRandom(3), candidates: () => sets[0]!, preempt });
  assert.deepEqual(lost.acting, ["compress"]);
  // An urgent defuse the draft would leave out does not preempt, so its class cannot starve the rest.
  const left = planGarden({ classes: GATE_GARDEN_CLASSES, state: drawsFavourCompress(), rng: seededRandom(3), candidates: () => [compress("src/lib/a.ts"), defuse("test/a.test.ts", true)], preempt, offered: () => [] });
  assert.deepEqual(left.acting, ["compress"], "an urgent defuse that is not on offer falls back to the draw");
});

/** One real pass on day `day` over `candidates`; with `refusedPaths` the landing guard refuses a draft of them. */
function pass(f: Awaited<ReturnType<typeof gateFixture>>, day: 1 | 2 | 3, candidates: GateGardenAction[], refusedPaths?: string[]) {
  let drafted: string[] = [];
  const before = f.logs.length;
  runGarden({
    ...f.spec,
    inventoryAsync: undefined,
    cheapFingerprint: () => `t15073-day-${day}`,
    inventory: () => ({ candidates, tally: { trials: 0, successes: 0 } }),
    landingRefusal: refusedPaths ? () => "refused by the guard" : undefined,
    prepare: () => [],
    apply: (_ws: GardenCheckout, plan: { actions: GateGardenAction[] }) => {
      drafted = plan.actions.map((a) => a.target);
      return refusedPaths && { paths: refusedPaths, title: "chore(plan): draft", body: "draft" };
    },
  }, { ...f.deps, clock: fixedClock(Date.parse(`2026-11-${27 + day}T12:00:00Z`)) });
  const scorecard = f.logs.slice(before).find((l) => l.step === "gate.scorecard");
  return { acting: scorecard?.data.acting, drafted };
}

function refusedRecords(stateDir: string): Record<string, { path?: string }> {
  return (JSON.parse(readFileSync(gardenStatePath(stateDir, "gate"), "utf8")) as { refusedActions?: Record<string, { path?: string }> }).refusedActions ?? {};
}

const A = "test/a.test.ts";
const B = "test/b.test.ts";
const OTHER = "src/lib/a.ts";

// W1-T15073: a refused urgent defuse preempts exactly when its class's draft would offer it again.
for (const row of [
  { name: "its record went stale and it is alone in its class", next: [defuse(A, true, 2)], acting: "defuse", drafted: [A] },
  { name: "its record went stale beside another defuse", next: [defuse(A, true, 2), defuse(B, false)], acting: "defuse", drafted: [A, B] },
  { name: "its record still matches but a lone action with no shard is redrafted", next: [defuse(A, true, 3)], acting: "defuse", drafted: [A] },
  { name: "its record still matches beside another defuse, so the draft leaves it out", next: [defuse(A, true, 3), defuse(B, false)], acting: "compress", drafted: [OTHER] },
]) {
  test(`W1-T15073: the pass after a refused lone urgent defuse, when ${row.name}, acts ${row.acting}`, async (t) => {
    const f = await gateFixture(t);
    writeFileSync(gardenStatePath(f.stateDir, "gate"), JSON.stringify(drawsFavourCompress()) + "\n");
    const first = pass(f, 1, [compress(OTHER), defuse(A, true, 3)], ["plan/tasks.d/draft.yaml"]);
    assert.deepEqual(first, { acting: ["defuse"], drafted: [A] });
    const record = refusedRecords(f.stateDir)[`defuse:${A}`];
    assert.ok(record, "the refused lone defuse is recorded");
    assert.equal(record.path, undefined, "it has no shard of its own");
    const second = pass(f, 2, [compress(OTHER), ...row.next]);
    assert.deepEqual(second, { acting: [row.acting], drafted: row.drafted });
  });
}

test("W1-T15073: a refused urgent defuse with its own shard waits on the draw until that shard changes", async (t) => {
  const f = await gateFixture(t);
  writeFileSync(gardenStatePath(f.stateDir, "gate"), JSON.stringify(drawsFavourCompress()) + "\n");
  const shard = "plan/tasks.d/W1-T1-defuse.yaml";
  mkdirSync(join(f.deps.repoRoot, "plan/tasks.d"), { recursive: true });
  writeFileSync(join(f.deps.repoRoot, shard), "refused bytes\n");
  const candidates = [compress(OTHER), { ...defuse(A, true), target: "W1-T1" }];
  pass(f, 1, candidates, [shard]);
  assert.equal(refusedRecords(f.stateDir)["defuse:W1-T1"]?.path, shard);
  assert.deepEqual(pass(f, 2, candidates), { acting: ["compress"], drafted: [OTHER] });
  writeFileSync(join(f.deps.repoRoot, shard), "repaired bytes\n");
  assert.deepEqual(pass(f, 3, candidates), { acting: ["defuse"], drafted: ["W1-T1"] });
});

test("W1-T15073: an urgent defuse in the later half of a bisection still preempts, so the bisection reaches it", async (t) => {
  const f = await gateFixture(t);
  const state = { ...drawsFavourCompress(), refusedSuspects: { keys: [`defuse:${B}`, `defuse:${A}`], at: "2026-11-27T00:00:00Z" } };
  writeFileSync(gardenStatePath(f.stateDir, "gate"), JSON.stringify(state) + "\n");
  assert.deepEqual(pass(f, 1, [compress(OTHER), defuse(B, false), defuse(A, true)]), { acting: ["defuse"], drafted: [B] });
});
