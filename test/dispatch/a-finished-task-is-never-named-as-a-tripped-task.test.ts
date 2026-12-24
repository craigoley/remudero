import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDaemon, type StarvationCensus } from "#src/lib/daemon.js";
import {
  curatedCandidates, runnableCandidates, tallyDispatchFilters, type NextRunnableOpts,
} from "#src/lib/drain.js";
import { requestStop, stopDetail } from "#src/lib/fleet-control.js";
import { loadPlanFromYaml, type Plan, type Task } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const TRIPPED = "W1-T1";

function planWith(status: Task["status"], extra: Partial<Task> = {}): Plan {
  return loadPlanFromYaml(JSON.stringify([{
    id: TRIPPED, title: "Return a named widget", repo: "remudero", type: "implement", verify: "auto", origin: "architect",
    files: ["src/lib/widget.ts"], acceptance: [{ claim: "Returns the widget", proof: "unit test: returns the widget" }],
    status, ...extra,
  }]), "finished-task fixture");
}

const noCredit = () => false;

/** Every hook that names a task as held, broken or in need of a person, recorded by its own name. */
function namingHooks(): { fired: string[]; opts: NextRunnableOpts } {
  const fired: string[] = [];
  return {
    fired,
    opts: {
      onCircuitBreak: () => void fired.push("circuit-break"),
      onIndeterminate: () => void fired.push("indeterminate"),
      onLifetimeCapExceeded: () => void fired.push("lifetime-cap"),
      onLifetimePressure: () => void fired.push("lifetime-pressure"),
      onRecordTaskRouted: () => void fired.push("record-task"),
      onOperatorBuildRouted: () => void fired.push("operator-build"),
    },
  };
}

/** What an idle daemon reports about its queue: the starvation pages, and the tasks its breaker hook was told of. */
async function idleDaemon(plan: Plan): Promise<{ pages: StarvationCensus[]; broken: string[]; rows: string[] }> {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}finished-task-root-`));
  const pages: StarvationCensus[] = [];
  const broken: string[] = [];
  const rows: string[] = [];
  let polls = 0;
  await runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => noCredit,
    isCircuitTripped: (id) => id === TRIPPED,
    onCircuitBreak: (task) => void broken.push(task.id),
    onStarvation: (census) => void pages.push(census),
    runOne: async (id) => { throw new Error(`${id} was started; nothing here may start`); },
    log: (step) => void rows.push(step),
    checkStop: () => stopDetail(root),
    sleep: async () => { if (++polls >= 3) requestStop(root, "test done polling"); },
  });
  return { pages, broken, rows };
}

test("W1-T18461: an idle queue whose only tripped task is finished pages nobody", async () => {
  const finished = await idleDaemon(planWith("done"));
  assert.deepEqual(finished.pages, []);
  assert.deepEqual(finished.broken, []);
  assert.equal(finished.rows.includes("dispatch.circuit_broken"), false);
});

test("W1-T18461: an unfinished tripped task is still named and still pages", async () => {
  const open = await idleDaemon(planWith("queued"));
  assert.deepEqual(open.pages.map((page) => page.circuitBroken.ids), [[TRIPPED]]);
  assert.deepEqual(open.broken, [TRIPPED]);
  assert.equal(open.rows.includes("dispatch.circuit_broken"), true);
});

test("W1-T18461: a finished task is named once, as finished, whichever later guard would have refused it", () => {
  const cases: Array<{ hook: string; task?: Partial<Task>; opts: NextRunnableOpts; curated: boolean }> = [
    { hook: "circuit-break", opts: { isCircuitTripped: () => true }, curated: true },
    { hook: "indeterminate", opts: { isIndeterminate: () => true }, curated: true },
    { hook: "lifetime-cap", opts: { isLifetimeCapExceeded: () => true }, curated: false },
    { hook: "operator-build", task: { files: [".github/workflows/ci.yml"] }, opts: {}, curated: false },
  ];
  for (const { hook, task, opts, curated } of cases) {
    const passes = curated ? ["natural", "curated"] as const : ["natural"] as const;
    for (const pass of passes) {
      const pick = (status: Task["status"]) => {
        const plan = planWith(status, task);
        const hooks = namingHooks();
        const tally = tallyDispatchFilters();
        const all = { ...opts, ...hooks.opts, onFiltered: tally.onFiltered };
        const picked = pass === "natural" ? runnableCandidates(plan, noCredit, 1, all) : curatedCandidates(plan, [TRIPPED], [], noCredit, 1, all);
        return { picked: picked.map(({ id }) => id), fired: hooks.fired, finished: tally.snapshot()["status-done-without-credit"].ids };
      };
      assert.equal(pick("queued").fired.includes(hook), true, `${pass}: ${hook} names a queued task`);
      for (const status of ["done", "merged"] as const) {
        assert.deepEqual(pick(status), { picked: [], fired: [], finished: [TRIPPED] }, `${pass}: ${hook}, status ${status}`);
      }
    }
  }
});
