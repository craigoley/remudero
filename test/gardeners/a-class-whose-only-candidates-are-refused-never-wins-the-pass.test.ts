import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { gardenStatePath, runGarden, type GardenerDeps, type GardenState } from "#src/lib/gardener.js";
import { sampleBeta, seededRandom } from "#src/lib/knowledge-value.js";
import { PLAN_GARDEN_CLASSES, planGardenSpec, type PlanGardenClass } from "#src/lib/plan-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const duplicate = "W1-T14020";
const retirement = "W1-T9715";
const shard = (id: string) => `plan/tasks.d/${id}-task.yaml`;
const seed = 1;
const classes = { merge: { alpha: 1000, beta: 1 }, retire: { alpha: 3, beta: 1 }, repoint: { alpha: 1, beta: 1 } };

function planFixture(t: TestContext) {
  const { dir: repoRoot } = gitRepo({ scope: t });
  const stateDir = join(repoRoot, "state");
  const statePath = gardenStatePath(stateDir, "plan");
  mkdirSync(join(repoRoot, "plan/tasks.d"), { recursive: true });
  mkdirSync(stateDir);
  writeFileSync(join(repoRoot, "plan/tasks.yaml"), "[]\n");
  writeFileSync(statePath, JSON.stringify({ classes }));

  function file(id: string, title: string, extra = "") {
    writeFileSync(join(repoRoot, shard(id)), [
      `- id: ${id}`,
      `  title: ${title}`,
      "  repo: remudero",
      "  type: implement",
      "  files: [src/lib/example.ts]",
      "  acceptance:",
      '    - claim: "the delivered change is present"',
      "      proof: 'grep: delivered in src/lib/example.ts'",
      extra,
    ].join("\n"));
  }

  const addDuplicate = (id: string) => file(id, "record the queue size", "  status: queued\n");
  addDuplicate("W1-T14019");
  addDuplicate(duplicate);
  file("W1-T9714", "remove the abandoned dependency", "  status: blocked\n  retirement: retired\n");
  file(retirement, "reconcile the branch inventory", "  status: queued\n  depends_on: [W1-T9714]\n");

  let tick = 0;
  let refuseLanding = false;
  const landings: string[][] = [];
  const dropped: unknown[] = [];
  const deps: GardenerDeps = {
    repoRoot, stateDir, seed,
    log: (event, data) => {
      if (event === "plan.garden_refused_actions_dropped") dropped.push(data?.actions);
    },
    mergedPlanLint: () => undefined,
    openWorkspace: () => {
      const root = join(repoRoot, "draft", String(tick));
      cpSync(join(repoRoot, "plan"), join(root, "plan"), { recursive: true });
      return {
        root,
        land: ({ paths }) => {
          landings.push([...paths]);
          return refuseLanding ? undefined : "https://github.com/acme/remudero/pull/1";
        },
        dispose: () => rmSync(root, { recursive: true }),
      };
    },
  };
  const spec = { ...planGardenSpec(deps), cheapFingerprint: () => String(tick) };
  const state = () => JSON.parse(readFileSync(statePath, "utf8")) as GardenState<PlanGardenClass>;
  return {
    addDuplicate, landings, dropped, state,
    disableRetire: () => writeFileSync(join(stateDir, "PLAN_OFF-retire"), ""),
    pass: (refuse = false) => {
      tick++;
      refuseLanding = refuse;
      return runGarden(spec, { ...deps, clock: fixedClock(tick * 86_400_000) });
    },
  };
}

test("W1-T14866 criterion 1: a refused-only winner yields to the next eligible class", (t) => {
  const f = planFixture(t);
  const rng = seededRandom(seed);
  const [mergeDraw, retireDraw] = PLAN_GARDEN_CLASSES.map((actionClass) => sampleBeta({ ...classes[actionClass], mean: 0 }, rng));
  assert.ok(mergeDraw! > retireDraw! && retireDraw! >= 0.5, "both draws qualify and merge draws higher");

  f.pass(true);
  assert.deepEqual(f.landings, [[shard(duplicate)]]);
  assert.equal(f.state().refusedActions?.[`merge:${duplicate}`]?.path, shard(duplicate));

  const result = f.pass();
  assert.deepEqual(
    { acting: result.plan?.acting, targets: result.plan?.actions.map((action) => action.target) },
    { acting: ["retire"], targets: [retirement] },
  );
  assert.deepEqual(f.landings, [[shard(duplicate)], [shard(retirement)]]);
});

test("W1-T14866 criterion 2: the unrestricted draw, refusal filtering, and bisection still apply", (t) => {
  const f = planFixture(t);
  assert.equal(f.state().refusedActions, undefined);
  const first = f.pass(true);
  assert.deepEqual(first.plan?.acting, ["merge"]);
  assert.deepEqual(first.plan?.actions.map((action) => action.target), [duplicate]);
  assert.equal(f.state().refusedActions?.[`merge:${duplicate}`]?.path, shard(duplicate));

  f.disableRetire();
  assert.deepEqual(f.pass().plan?.actions, []);
  assert.equal(f.state().lastPass, undefined, "the refused work remains eligible for reconsideration when its shard changes");
  assert.deepEqual(f.dropped, [[`merge:${duplicate}`]]);

  const batch = ["W1-T14021", "W1-T14022"];
  for (const id of batch) f.addDuplicate(id);
  assert.deepEqual(f.pass(true).plan?.actions.map((action) => action.target), batch);
  assert.deepEqual(f.pass(true).plan?.actions.map((action) => action.target), batch, "the repeated draft starts the bisection");
  assert.deepEqual(f.state().refusedSuspects?.keys, batch.map((id) => `merge:${id}`));
  assert.deepEqual(f.pass().plan?.actions.map((action) => action.target), batch.slice(0, 1));
  assert.deepEqual(f.landings, [[shard(duplicate)], batch.map(shard), batch.slice(0, 1).map(shard)]);
});
