/**
 * W1-T20367: a gardener with a poor record still gets a turn.
 *
 * A class acts only when its Beta draw reaches even odds, and it learns only from what it lands. The fix lane, flow and
 * CI friction gardeners have one class each, so a run of debits ended their evidence and with it the gardener: at 3/17
 * a pass acts about once in 2,500. Escalations go through the same draw, so nothing would have told a person either.
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { GARDEN_TRIAL_AFTER_MS, gardenStatePath, planGarden, readGardenState, runGarden, type GardenAction, type GardenCheckout, type GardenSpec, type GardenState } from "#src/lib/gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

type C = "draft" | "tidy";
type A = GardenAction<C>;
const T0 = Date.parse("2026-12-31T00:00:00Z");
const poor = { alpha: 1, beta: 100_000 };
const good = { alpha: 100_000, beta: 1 };
const act = (c: C): A => ({ class: c, target: `${c}:one`, reason: "r" }) as A;

function garden(t: { after: (fn: () => void) => void }, over: Partial<GardenSpec<C, A[], A, GardenCheckout>> = {}, classes: Partial<GardenState<C>["classes"]> = {}) {
  const repo = gitRepo({ kind: "garden-trial" });
  t.after(() => repo.cleanup());
  const rows: { step: string; data: Record<string, unknown> }[] = [];
  const path = gardenStatePath(repo.dir, "trial");
  let lands: string | undefined = "https://github.com/acme/remudero/pull/7";
  let reads = 0;
  const spec: GardenSpec<C, A[], A, GardenCheckout> = {
    name: "trial", classes: ["draft"], measuredLater: ["draft"], cheapFingerprint: () => "same", fingerprint: () => "same",
    inventory: () => (reads++, [act("draft")]), candidates: (all) => all, scorecard: () => ({}),
    apply: (ws) => { if (lands === undefined) return undefined; writeFileSync(join(ws.root, "a.md"), "a\n"); return { paths: ["a.md"], title: "t", body: "b" } as never; },
    ...over,
  };
  writeFileSync(path, JSON.stringify({ classes: { draft: poor, ...(spec.classes.includes("tidy") ? { tidy: good } : {}), ...classes } }));
  const pass = (at: number, prState: "open" | "merged" | "closed" = "open") => {
    runGarden(spec, {
      stateDir: repo.dir, repoRoot: repo.dir, clock: fixedClock(at), seed: 7, log: (step, data) => void rows.push({ step, data: data as Record<string, unknown> }),
      openWorkspace: () => ({ root: repo.dir, branch: "b", land: () => lands!, dispose: () => {} }), prState: () => prState, mergedPlanLint: () => undefined,
    });
    return rows.filter((r) => r.step === "trial.scorecard");
  };
  return { pass, state: () => readGardenState<C>(path, spec.classes), reads: () => reads, landNothing: () => { lands = undefined; } };
}

test("W1-T20367 criterion 1: a gardener whose only class lost every draw for three days files on the next pass, over the same inputs", (t) => {
  const g = garden(t);
  assert.equal(g.pass(T0).at(-1)!.data.quiet, "lost_draw", "the row says why the pass filed nothing");
  assert.equal(g.state().idleSince?.draft, "2026-12-31T00:00:00.000Z");
  assert.equal(g.pass(T0 + GARDEN_TRIAL_AFTER_MS - 1).length, 1, "before the three days the same inputs are not read again");
  const filed = g.pass(T0 + GARDEN_TRIAL_AFTER_MS).at(-1)!.data;
  assert.deepEqual([filed.actions, filed.trial, filed.pr_url, filed.quiet], [1, "draft", "https://github.com/acme/remudero/pull/7", undefined]);
  assert.deepEqual(g.state().idleSince, {}, "landing ends the wait");
  assert.deepEqual(g.state().classes.draft, poor, "a turn is not a credit: only the measured effect moves the record");
});

test("W1-T20367 criterion 2: a turn that lands nothing starts a new wait, so a due class does not force a full read on every tick", (t) => {
  const g = garden(t);
  g.landNothing();
  g.pass(T0);
  g.pass(T0 + GARDEN_TRIAL_AFTER_MS);
  assert.equal(g.reads(), 2);
  assert.equal(Date.parse(g.state().idleSince!.draft!), T0 + GARDEN_TRIAL_AFTER_MS);
  g.pass(T0 + GARDEN_TRIAL_AFTER_MS + 60_000);
  assert.equal(g.reads(), 2);
});

test("W1-T20367 criterion 3: a due class with nothing left to do gets no turn and stops waiting", (t) => {
  let work = [act("draft")];
  const g = garden(t, { inventory: () => work });
  g.pass(T0);
  work = [];
  const row = g.pass(T0 + GARDEN_TRIAL_AFTER_MS).at(-1)!.data;
  assert.deepEqual([row.actions, row.trial, row.quiet], [0, undefined, "nothing_to_do"]);
  assert.deepEqual(g.state().idleSince, {});
});

test("W1-T20367 criterion 4: a due class goes before a class that wins every draw, but not while that class's PR is open", (t) => {
  const g = garden(t, { classes: ["draft", "tidy"], measuredLater: ["draft", "tidy"], inventory: () => [act("draft"), act("tidy")] });
  assert.deepEqual(g.pass(T0).at(-1)!.data.acting, ["tidy"]);
  const waits = g.pass(T0 + GARDEN_TRIAL_AFTER_MS, "open");
  assert.equal(waits.filter((r) => (r.data.acting as string[]).includes("draft")).length, 0);
  assert.deepEqual(g.pass(T0 + GARDEN_TRIAL_AFTER_MS + 60_000, "merged").at(-1)!.data.acting, ["draft"]);
});

test("W1-T20367 criterion 5: a class judged by a person's decision gets no turn: a closed pull request stays a no", (t) => {
  const g = garden(t, { measuredLater: undefined, decision: ["draft"] });
  g.pass(T0);
  assert.equal(g.pass(T0 + 10 * GARDEN_TRIAL_AFTER_MS).length, 1);
});

test("W1-T20367 criterion 6: a class that is switched off, or whose actions were refused, gets no turn, and an urgent action goes first", () => {
  const base = { classes: ["draft", "tidy"] as C[], state: { classes: { draft: poor, tidy: good } }, rng: () => 0.5, candidates: () => [act("draft"), act("tidy")], trial: "draft" as C };
  assert.deepEqual(planGarden(base).acting, ["draft"]);
  assert.deepEqual(planGarden({ ...base, switchedOff: (c) => c === "draft" }).acting, ["tidy"]);
  assert.deepEqual(planGarden({ ...base, canAct: (actions) => actions[0]!.class !== "draft" }).acting, ["tidy"]);
  assert.deepEqual(planGarden({ ...base, preempt: (a) => a.class === "tidy" }).acting, ["tidy"]);
});

test("W1-T20367 criterion 7: a state file whose waits are not times is refused by name", (t) => {
  const repo = gitRepo({ kind: "garden-trial-bad" });
  t.after(() => repo.cleanup());
  const path = gardenStatePath(repo.dir, "trial");
  writeFileSync(path, JSON.stringify({ classes: { draft: poor }, idleSince: { draft: "soon" } }));
  assert.throws(() => readGardenState<C>(path, ["draft"]), /`idleSince` is not a timestamp per class/);
  assert.match(readFileSync(path, "utf8"), /soon/, "the file is left for repair");
});
