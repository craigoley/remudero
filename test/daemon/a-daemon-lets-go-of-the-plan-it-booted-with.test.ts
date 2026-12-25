/**
 * W1-T18933: a daemon replaces its plan at every reload, but the command around the loop and the two sweep passes kept the
 * plan read at boot for as long as the daemon ran: a second whole copy, for nothing. Each test follows the boot plan with
 * a weak reference while the daemon waits after a reload.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { Config } from "#src/lib/config.js";
import { runDaemon } from "#src/lib/daemon.js";
import type { Plan } from "#src/lib/plan.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { daemonCommand } from "#test/helpers/run-task-test.js";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
/** Whether `plan` is still held once every other pending turn has run. */
async function stillHeld(plan: WeakRef<Plan>): Promise<boolean> {
  for (let i = 0; i < 3; i++) {
    await nextTurn();
    gc();
  }
  return plan.deref() !== undefined;
}
const emptyPlan = (): Plan => ({ tasks: [], byId: new Map() });

function planFile(t: TestContext): { root: string; plan: string } {
  const root = makeTempDir("boot-plan");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"), { recursive: true });
  const plan = join(root, "tasks.yaml");
  writeFileSync(plan, "- id: T1\n  title: fixture\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: human\n  risk: medium\n  status: queued\n");
  return { root, plan };
}

test("W1-T18933: after a reload, neither the command nor its sweep passes hold the plan the daemon booted with", async (t) => {
  const { root, plan } = planFile(t);
  let before: boolean | undefined, after: boolean | undefined;
  await daemonCommand(["--allow-self-target", "--plan", plan, "--max", "0"], {
    config: { root, claudeBin: "/bin/true" } as Config,
    // As the loop does: it takes the boot plan and drops it for the fresh one. Not async, so this stand-in keeps nothing.
    runDaemon: (current, deps) => {
      const boot = new WeakRef(current);
      return (async () => {
        before = await stillHeld(boot);
        deps.onPlanReload?.(emptyPlan());
        after = await stillHeld(boot);
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      })();
    },
  });
  assert.equal(before, true, "the boot plan is the current plan until a reload");
  assert.equal(after, false, "the boot plan is still held after the reload");
});

test("W1-T18933: the read started at boot lets go of its plan and its answer once the first tick has taken it", async (t) => {
  const { root, plan } = planFile(t);
  const answers: Array<WeakRef<object>> = [];
  let taken: boolean | undefined, after: boolean | undefined, answerAfter: boolean | undefined;
  await daemonCommand(["--allow-self-target", "--plan", plan], {
    config: { root, claudeBin: "/bin/true" } as Config,
    startReadPlane: (() => ({
      read: async ({ plan: asked }: { plan: Plan }) => {
        const facts = { plan: asked, projection: [], openBranches: [], creditUpdates: [], openPrViews: [] };
        answers.push(new WeakRef(facts));
        return { generation: answers.length, source: "inline", publishedAtMs: Date.now(), settledAtMs: Date.now(), facts };
      },
      stop: async () => {},
    })) as never,
    runDaemon: (current, deps) => {
      const boot = new WeakRef(current);
      const firstTick = deps.refreshMergedAsync!(current);
      return (async () => {
        await firstTick;
        taken = answers.length === 1;
        const fresh = emptyPlan();
        deps.onPlanReload?.(fresh);
        await deps.refreshMergedAsync!(fresh);
        after = await stillHeld(boot);
        answerAfter = answers[0]!.deref() !== undefined;
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      })();
    },
  });
  assert.equal(taken, true, "control: the first tick took the read started at boot");
  assert.equal(answers.length, 2, "control: the next tick read again");
  assert.equal(after, false, "the boot plan is still held after the next tick's read");
  assert.equal(answerAfter, false, "the boot read's answer is still held after the next tick's read");
});

test("W1-T18933: after a reload, the loop does not hold the plan the daemon booted with", async () => {
  let ticks = 0;
  let after: boolean | undefined;
  let boot: WeakRef<Plan> | undefined;
  const start = (): ReturnType<typeof runDaemon> => {
    const plan = emptyPlan();
    boot = new WeakRef(plan);
    return runDaemon(plan, {
      ...hostIndependentDaemonDeps(),
      reloadPlan: () => emptyPlan(),
      refreshMerged: () => () => false,
      checkStop: () => ticks > 3 ? "fixture done" : undefined,
      runOne: async () => { throw new Error("an empty plan dispatches nothing"); },
      log: (step) => { if (step === "daemon.tick") ticks++; },
      sleep: async () => { if (ticks > 1) after = await stillHeld(boot!); },
    }, { pollIntervalMs: 1 });
  };
  await start();
  assert.equal(after, false, "the loop still holds the boot plan after a reload");
});
