// OBSERVED 2026-12-28 on the fleet host: gardeners took 0.6 of core's 5.7 cores. A pass was due whenever main moved, 353 times that
// day, and passes rose from 214 to 799 a day in three days, most of them reading the same history to the same answer.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import {
  GARDEN_LONGEST_WAIT_MS, GARDEN_OWN_PACE_OFF, GARDEN_PASS_STEP, OWN_PACE_GARDENS, gardenOwnPaceHolds, gardenPaceFields, gardenPacingDue, gardenPacingPath, gardenRowIsFinding,
  readGardenPacing, recordGardenPacing, startGardenOffLoop,
} from "#src/lib/garden-registry.js";
import { gardenEffectsPath, gardenPassDue, gardenPendingSignal, gardenStatePath, runGarden, type GardenAction, type GardenCheckout, type GardenerDeps, type GardenSpec } from "#src/lib/gardener.js";
import { runGardenerOverseer } from "#src/lib/gardener-overseer.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildRegisteredGarden, runRegisteredGardenPass, type GardenBuildContext } from "#test/helpers/run-task-test.js";

const MINUTE = 60_000, HOUR = 60 * MINUTE, START = Date.parse("2026-12-28T00:00:00.000Z");
const PR = "https://github.com/o/r/pull/7";
type C = "a";

/** A garden whose cheap inputs change on every poll, as those that name main's commit do on a busy day. */
function busy(t: TestContext, state: Record<string, unknown> = {}) {
  const { dir: stateDir } = ownedFixtureDir(t, "own-pace");
  const world = { now: START, input: 0, open: true, stamp: "s1", main: "m1" };
  const clock = clockFromMillisFn(() => world.now);
  writeFileSync(gardenStatePath(stateDir, "scout"), JSON.stringify({ classes: { a: { alpha: 3, beta: 1 } }, lastCheap: "before", ...state }));
  const deps: GardenerDeps = { stateDir, repoRoot: stateDir, clock, log: () => {}, prState: () => (world.open ? "open" : "merged"),
    openWorkspace: () => { throw new Error("this garden files nothing"); },
    pendingSignal: (url) => gardenPendingSignal(url, world.open ? [{ url: PR, headRefOid: "h", updatedAt: world.stamp }] : [], world.main) };
  const spec: GardenSpec<C, unknown, GardenAction<C>, GardenCheckout> = { name: "scout", classes: ["a"], cheapFingerprint: () => `input-${world.input}`,
    inventory: () => ({}), fingerprint: () => `found-${world.input}`, candidates: () => [], scorecard: () => ({}), apply: () => undefined, review: { a: "reviewed" } };
  const due = () => gardenPassDue(spec, { ...deps, ownPaceHolds: () => gardenOwnPaceHolds(stateDir, "scout", clock) });
  /** Poll once a minute; a due pass runs and records `found`. Returns when the passes started. */
  const poll = (minutes: number, found = false): number[] => {
    const at: number[] = [];
    for (let i = 0; i < minutes; i++) {
      world.now += MINUTE; world.input += 1; world.main = `m${world.input}`;
      if (!due()) continue;
      at.push(world.now);
      runGarden(spec, deps);
      recordGardenPacing(stateDir, "scout", found, { clock });
    }
    return at;
  };
  return { stateDir, world, clock, due, poll };
}

test("W1-T19794: a gardener that finds nothing new waits longer each time though main keeps moving, and never over six hours", (t) => {
  const g = busy(t);
  recordGardenPacing(g.stateDir, "scout", true, { clock: g.clock });
  const passes = g.poll(4 * 24 * 60);
  const waits = passes.slice(1).map((at, i) => at - passes[i]!);
  assert.ok(passes.length < 40, `four quiet days cost ${passes.length} passes, not one a poll`);
  assert.ok(waits[8]! > waits[1]!, "the wait grows with the quiet");
  assert.equal(Math.max(...waits), GARDEN_LONGEST_WAIT_MS, "and stops growing at six hours");
  assert.equal(GARDEN_LONGEST_WAIT_MS, 6 * HOUR);
  recordGardenPacing(g.stateDir, "scout", true, { clock: g.clock });
  assert.equal(g.poll(5, true).length, 5, "after a finding every poll is due again");
});

test("W1-T19794: the longest wait also bounds the gardeners that were paced before", (t) => {
  const { dir } = ownedFixtureDir(t, "own-pace-old");
  let now = START;
  const clock = clockFromMillisFn(() => now);
  recordGardenPacing(dir, "selector-shadow", true, { clock });
  now += 48 * HOUR;
  recordGardenPacing(dir, "selector-shadow", false, { clock });
  now += GARDEN_LONGEST_WAIT_MS - 1;
  assert.equal(gardenPacingDue(dir, "selector-shadow", { clock }), false);
  now += 1;
  assert.equal(gardenPacingDue(dir, "selector-shadow", { clock }), true, "two quiet days would otherwise have meant a day's wait");
});

test("W1-T19794: a settled pull request, the overseer's heal and the off switch end a wait at once", (t) => {
  const pending = { prUrl: PR, actionClass: "a", baseline: { trials: 0, successes: 0 } };
  const quiet = (state: Record<string, unknown> = {}) => {
    const g = busy(t, state);
    recordGardenPacing(g.stateDir, "scout", true, { clock: g.clock });
    g.poll(12 * 60);
    g.world.now += MINUTE; g.world.input += 1;
    assert.equal(g.due(), false, "the control: the garden is in a wait");
    return g;
  };
  const open = quiet({ pending });
  open.world.main = "moved"; open.world.stamp = "commented";
  assert.equal(open.due(), false, "main moving and a comment on the open pull request teach the garden nothing");
  open.world.open = false;
  assert.equal(open.due(), true, "a pull request that left the open list is settled at once");

  const healed = quiet();
  writeFileSync(gardenStatePath(healed.stateDir, "scout"), JSON.stringify({ classes: { a: { alpha: 3, beta: 1 } } }));
  assert.equal(healed.due(), true, "a heal asks for a fresh look");

  for (const name of [GARDEN_OWN_PACE_OFF, `${GARDEN_OWN_PACE_OFF}-scout`]) {
    const off = quiet();
    writeFileSync(join(off.stateDir, name), "");
    assert.equal(off.due(), true, `${name} gives the garden its old pace back`);
    rmSync(join(off.stateDir, name));
    writeFileSync(join(off.stateDir, `${GARDEN_OWN_PACE_OFF}-ci-friction`), "");
    assert.equal(off.due(), false, "a switch for another garden changes nothing here");
  }
});

test("W1-T19794: the gardeners that watch stuck work, the host and gates keep their pace", (t) => {
  const { dir } = ownedFixtureDir(t, "own-pace-kept");
  let now = START;
  const clock = clockFromMillisFn(() => now);
  for (const name of ["stuck-state", "host-resource", "gate"] as const) {
    assert.equal(OWN_PACE_GARDENS.has(name), false);
    recordGardenPacing(dir, name, true, { clock });
    now += 24 * HOUR;
    recordGardenPacing(dir, name, false, { clock });
    assert.equal(gardenOwnPaceHolds(dir, name, clock), false, `${name} is never held`);
  }
});

test("W1-T19794: a scorecard alone is no finding, and a row nobody listed is one", () => {
  assert.equal(gardenRowIsFinding("scout.scorecard", { files: 3, pr_url: null, awaiting: PR, actions: 0 }), false);
  for (const row of [{ pr_url: PR }, { pr_url: null, waiting: ["plan/x.yaml"] }, { pr_url: null, filing_failed: 1 }, { pr_url: null, landing_refused: true }]) {
    assert.equal(gardenRowIsFinding("scout.scorecard", row), true, JSON.stringify(row));
  }
  for (const step of ["github_app.token_refreshed", "ci-friction.pass", "config.randomised_recommendations_unread", "scout.repeats_read"]) assert.equal(gardenRowIsFinding(step), false, step);
  for (const step of ["scout.gardener_judged", "scout.pending_released", "ci-friction.a_row_added_later"]) assert.equal(gardenRowIsFinding(step), true, step);
});

test("W1-T19794: a real pass records whether it found something, and a failed one records nothing", async (t) => {
  const { dir: root, git } = gitRepo({ scope: t });
  const stateDir = join(root, "state");
  mkdirSync(stateDir); mkdirSync(join(root, "plan")); writeFileSync(join(root, "plan/tasks.yaml"), "- id: [\n");
  const steps: string[] = [];
  const ctx: GardenBuildContext = { config: { root, claudeBin: "/bin/true" } as GardenBuildContext["config"], repoRoot: root, owner: "acme", repo: "remudero",
    log: (step) => { steps.push(step); }, raiseDuplicate: () => assert.fail("an empty repository raises nothing") };
  assert.equal(await runRegisteredGardenPass("scout", [], ctx), 1, "the plan does not parse yet");
  assert.equal(steps.at(-1), "scout.gardener_failed");
  assert.equal(readGardenPacing(stateDir, "scout"), undefined);
  writeFileSync(join(root, "plan/tasks.yaml"), "[]\n");

  const rows = [{ step: "verdict.merged", ts: "2026-12-28T00:00:00.000Z", run_id: "r1" }];
  writeLedger(rows, { dir: stateDir, rotations: [{ at: "2026-12-28T01:00:00.000Z", rows }] });
  const pacing = () => readGardenPacing(stateDir, "scout")!;
  const since = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
  const seed = () => writeFileSync(gardenPacingPath(stateDir, "scout"), JSON.stringify({ lastPassAt: since(8), lastNewAt: since(40) }));
  seed();
  const quietSince = pacing().lastNewAt;
  assert.equal(await runRegisteredGardenPass("scout", [], ctx), 0);
  assert.equal(steps.at(-1), "scout.scorecard");
  assert.equal(pacing().lastNewAt, quietSince, "a pass that only wrote its scorecard found nothing");
  assert.ok(Date.parse(pacing().lastPassAt) > Date.parse(since(1)));

  writeFileSync(join(root, "plan/tasks.yaml"), "[]\n\n");
  git("add", "plan");
  git("commit", "-q", "-m", "main moves");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const due = async (): Promise<boolean> => (await buildRegisteredGarden("scout", ctx)).due!();
  assert.equal(await due(), false, "main moved, and the garden still waits");
  writeFileSync(join(stateDir, GARDEN_OWN_PACE_OFF), "");
  assert.equal(await due(), true, "the control: without its own pace the same move makes it due");
  rmSync(join(stateDir, GARDEN_OWN_PACE_OFF));

  writeFileSync(gardenEffectsPath(stateDir, "scout"), JSON.stringify({ effects: [{ id: "e1", actionClass: "file-uncovered-symptom", verdict: "credit", kind: "effect", at: since(1) }] }));
  assert.equal(await due(), true, "a verdict on its own work is never held");
  assert.equal(await runRegisteredGardenPass("scout", [], ctx), 0);
  assert.equal(pacing().lastNewAt, pacing().lastPassAt, "and a pass that folded one found something");
});

test("W1-T19794: the pass row tells the wait, and the overseer calls no garden silent inside it", async (t) => {
  const { dir } = ownedFixtureDir(t, "own-pace-row");
  const rows: Array<Record<string, unknown>> = [];
  let now = START;
  const clock = clockFromMillisFn(() => now);
  recordGardenPacing(dir, "scout", true, { clock });
  now += 10 * HOUR;
  const started = now;
  const garden = startGardenOffLoop("scout", MINUTE, { clock, log: (step, extra) => { rows.push({ step, ts: clock.iso(), ...extra }); },
    spawnPass: async (_name, _args, signal) => { signal?.admitted?.(); recordGardenPacing(dir, "scout", false, { clock }); return 0; },
    pace: (at) => gardenPaceFields(dir, "scout", at) });
  await new Promise((done) => setImmediate(done));
  garden.stop();
  const told = rows.find((row) => row.step === GARDEN_PASS_STEP)!;
  assert.deepEqual([told.found, told.wait_ms], [false, 5 * HOUR]);
  assert.equal(gardenPaceFields(dir, "scout", started + 1), undefined, "an older record says nothing about a later pass");

  const noticed = (at: number, wait: Record<string, unknown>): unknown[] => {
    const seen: unknown[] = [];
    const past = Array.from({ length: 6 }, (_, i) => ({ step: GARDEN_PASS_STEP, name: "scout", exit: 0, ts: new Date(started - (5 - i) * HOUR).toISOString(), ...(i === 5 ? wait : {}) }));
    runGardenerOverseer({ stateDir: ownedFixtureDir(t, "own-pace-overseer").dir, clock: clockFromMillisFn(() => at), readRows: () => past, stateMtime: () => undefined,
      log: (step, extra) => { if (step === "gardener_overseer.noticed") seen.push(extra?.kind); }, escalate: () => PR });
    return seen;
  };
  assert.deepEqual(noticed(started + 5 * HOUR, {}), ["silence"], "the control: five quiet hours are a silence for an hourly garden");
  assert.deepEqual(noticed(started + 5 * HOUR, { wait_ms: 5 * HOUR }), []);
  assert.deepEqual(noticed(started + 9 * HOUR, { wait_ms: 5 * HOUR }), ["silence"], "a garden that stays away after its wait is still noticed");
});
