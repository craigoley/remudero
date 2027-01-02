import assert from "node:assert/strict";
import { appendFileSync, cpSync,mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { gardenStatePath, runGarden, type GardenerDeps } from "#src/lib/gardener.js";
import { planGardenSpec } from "#src/lib/plan-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const shard = (id: string) => `plan/tasks.d/${id}-task.yaml`;

function fixture(t: TestContext) {
  const { dir: repoRoot } = gitRepo({ scope: t });
  const stateDir = join(repoRoot, "state");
  mkdirSync(join(repoRoot, "plan/tasks.d"), { recursive: true });
  mkdirSync(stateDir);
  writeFileSync(join(repoRoot, "plan/tasks.yaml"), "[]\n");
  writeFileSync(gardenStatePath(stateDir, "plan"), JSON.stringify({ classes: { merge: { alpha: 1000, beta: 1 }, retire: { alpha: 3, beta: 1 }, repoint: { alpha: 1, beta: 1 } } }));
  const add = (id: string, status = "queued") => writeFileSync(join(repoRoot, shard(id)), [
    `- id: ${id}`, "  title: record the queue size", "  repo: remudero", "  type: implement", "  files: [src/lib/example.ts]",
    "  acceptance:", '    - claim: "the delivered change is present"', "      proof: 'grep: delivered in src/lib/example.ts'", `  status: ${status}`, "",
  ].join("\n"));
  add("W1-T14019");
  add("W1-T14020");
  let tick = 0;
  let refuse = false;
  const dropped: unknown[] = [];
  const deps: GardenerDeps = {
    repoRoot, stateDir, seed: 1,
    log: (event, data) => { if (event === "plan.garden_refused_actions_dropped") dropped.push(data?.actions); },
    mergedPlanLint: () => undefined,
    openWorkspace: () => {
      const root = join(repoRoot, "draft", String(tick));
      cpSync(join(repoRoot, "plan"), join(root, "plan"), { recursive: true });
      return { root, land: () => (refuse ? undefined : "https://github.com/acme/remudero/pull/1"), dispose: () => rmSync(root, { recursive: true }) };
    },
  };
  const spec = { ...planGardenSpec(deps), cheapFingerprint: () => String(tick) };
  return {
    dropped, add,
    path: (id: string) => join(repoRoot, shard(id)),
    revise: (id: string) => writeFileSync(join(repoRoot, shard(id)), [
      `- id: ${id}`, "  title: revise the queued record", "  repo: remudero", "  type: implement", "  files: [src/lib/example.ts]",
      "  acceptance:", '    - claim: "the delivered change is present"', "      proof: 'grep: delivered in src/lib/example.ts'", "  status: queued", "",
    ].join("\n")),
    pass: (refused = false) => {
      tick++;
      refuse = refused;
      return runGarden(spec, { ...deps, clock: fixedClock(tick * 86_400_000) });
    },
  };
}

test("W1-T20797: fix-lane.garden_refused_actions_dropped no longer recurs", (t) => {
  const f = fixture(t);
  f.pass(true);
  const first = f.pass();
  assert.equal(first.ran, true);
  const repeats = [f.pass(), f.pass(), f.pass()];
  assert.deepEqual(repeats.map((r) => r.ran), [false, false, false], "unchanged held refusals short-circuit before drafting");
  assert.equal(f.dropped.length, 1, "the real drop was recorded before repeat passes stopped");
  f.revise("W1-T14019");
  assert.equal(f.pass().ran, true, "a changed shard with the same task id invalidates the held-pass fingerprint");
});

test("W1-T20797: a refused shard whose bytes change is drafted again, though it parses the same", (t) => {
  const f = fixture(t);
  f.pass(true);
  f.pass();
  assert.equal(f.pass().ran, false, "the unchanged refusal holds the pass back");
  appendFileSync(f.path("W1-T14020"), "# reviewed\n");
  const again = f.pass();
  assert.deepEqual(again.plan?.actions.map((action) => action.target), ["W1-T14020"]);
  assert.equal(f.dropped.length, 1, "a drafted action is not a dropped one");
});

test("W1-T20797: the symptom is still recorded when its failure occurs", (t) => {
  const f = fixture(t);
  f.pass(true);
  assert.deepEqual(f.dropped, []);
  f.pass();
  assert.equal(f.dropped.length, 1, "the first drop is recorded");
  f.add("W1-T14021", "merged");
  f.pass();
  assert.equal(f.dropped.length, 2, "the same action is recorded again when a changed shard is really dropped");
  assert.ok(Array.isArray(f.dropped[0]) && (f.dropped[0] as string[]).length > 0);
  assert.deepEqual(f.dropped[1], f.dropped[0], "the repeated real drop has the same action identity");
});
